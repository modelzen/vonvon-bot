import {useCallback, useEffect, useRef, useState} from 'react';
import type {ToolState} from '@vonvon/protocol';
import {useActiveDevice, useClient} from '../client-context';
import {configureProvider} from '../device-copy';
import {isAcpTool, providerBackends, providerInstalled, providerNames, providerUsable, type SetupProvider} from '../setup/provider-state';

export type DiscoveredProvider = {id: string; displayName: string};
type Discovery = {providers: DiscoveredProvider[]; checking: boolean; message?: string};
const failureText = (error: unknown) => error instanceof Error ? error.message : 'Provider 状态读取失败，请重试。';

/** Snapshot authentication is cached; installed Claude & ACP providers probe login/readiness on first discovery. */
export function useProviderDiscovery(tools?: readonly ToolState[]) {
  const client = useClient();
  const device = useActiveDevice();
  const where = useRef(device);
  where.current = device;
  const readiness = tools?.map(tool => `${tool.tool}:${tool.installation}:${tool.compatibility?.status}:${tool.authentication}`).join('|') ?? 'snapshot';
  const [attempt, setAttempt] = useState(0);
  const key = readiness;
  const [result, setResult] = useState<Discovery & {key: string}>({key, providers: [], checking: true});
  const pendingByBackend = useRef(new Map<string, Promise<{state: ToolState['authentication']; message: string}>>());
  const checkedAttempt = useRef(0);
  const retry = useCallback(() => {
    setResult(previous => ({
      ...previous,
      providers: previous.providers.filter(provider => provider.id === 'codex-appserver'),
      checking: true,
      message: undefined,
    }));
    setAttempt(value => value + 1);
  }, []);
  useEffect(() => {
    let active = true;
    setResult(previous => ({...previous, checking: true, message: undefined}));
    void (async () => {
      const [reply, source] = await Promise.all([
        client.environment({type: 'backendCatalog'}),
        tools ? Promise.resolve(tools) : client.snapshot().then(snapshot => snapshot.tools),
      ]);
      if (reply.kind !== 'backends') throw new Error(reply.kind === 'refused' ? reply.message : 'Provider 目录读取失败。');
      const entries = Object.entries(providerBackends) as Array<[SetupProvider, string]>;
      const usableProviders = (states: readonly ToolState[]) =>
        reply.entries
          .filter(entry => entries.some(([tool, backend]) => backend === entry.id && providerUsable(states.find(item => item.tool === tool))))
          .map(entry => ({id: entry.id, displayName: entry.displayName}));

      let states = [...source];
      const force = attempt > checkedAttempt.current;
      const toProbe = entries.filter(([tool, backend]) => {
        if (tool === 'codex') return false;
        const item = states.find(t => t.tool === tool);
        return providerInstalled(item) && (item?.authentication === 'unknown' || force || pendingByBackend.current.has(backend));
      });

      const notices: string[] = [];
      if (toProbe.length) {
        checkedAttempt.current = attempt;
        if (active) setResult({key, providers: usableProviders(states), checking: true});
        await Promise.all(toProbe.map(async ([tool, backend]) => {
          try {
            let flight = pendingByBackend.current.get(backend);
            if (!flight) {
              flight = client.environment({type: 'backendLogin', id: backend, refresh: force}).then(answer => {
                if (answer.kind !== 'backendLogin' || answer.id !== backend) {
                  throw new Error(answer.kind === 'refused' ? answer.message : `${providerNames[tool]} 的配置读取失败。`);
                }
                return {state: answer.state, message: answer.message};
              });
              pendingByBackend.current.set(backend, flight);
            }
            let answer: {state: ToolState['authentication']; message: string};
            try {answer = await flight;} finally {pendingByBackend.current.delete(backend);}
            states = states.map(item => item.tool === tool ? {...item, authentication: answer.state} : item);
            if (answer.state === 'signedOut') {
              notices.push(`${providerNames[tool]} 还没配置好。${configureProvider(where.current, tool)}`);
            } else if (answer.state === 'unknown' && !isAcpTool(tool)) {
              notices.push(answer.message || `暂时无法确认 ${providerNames[tool]} 的配置，请重新检查。`);
            }
          } catch (error) {
            states = states.map(item => item.tool === tool ? {...item, authentication: 'unknown'} : item);
            if (!isAcpTool(tool)) {
              notices.push(`${providerNames[tool]} 的配置检查失败：${failureText(error)}`);
            }
          }
        }));
      }

      for (const [tool] of entries) {
        if (tool === 'codex') continue;
        const item = states.find(t => t.tool === tool);
        if (!toProbe.some(([probed]) => probed === tool) && providerInstalled(item) && item?.authentication === 'signedOut') {
          notices.push(`${providerNames[tool]} 还没配置好。${configureProvider(where.current, tool)}`);
        }
      }

      const providers = usableProviders(states);
      if (active) setResult({key, providers, checking: false, ...(notices.length ? {message: notices[0]} : {})});
    })().catch(error => {
      if (active) setResult({key, providers: [], checking: false, message: failureText(error)});
    });
    return () => {active = false;};
  }, [client, readiness, attempt]);
  const current: Discovery = result.key === key ? result : {providers: [], checking: true};
  return {...current, retry};
}
