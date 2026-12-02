import {useCallback, useEffect, useRef, useState} from 'react';
import {BUILTIN_BACKEND_IDS, NATIVE_JUDGE_BACKEND_IDS, type AgentId, type ModelCatalog} from '@vonvon/protocol';
import {useClient} from '../client-context';

/** Keep the Bot/purpose boundary of settings.models across eligible registered Providers. */
export function useBotModelCatalogs(botId: AgentId, purpose: 'titles' | 'comments') {
  const client = useClient();
  const [catalogs, setCatalogs] = useState<Partial<Record<string, ModelCatalog>>>({});
  const [refreshing, setRefreshing] = useState(false);
  const serial = useRef(0);
  const refresh = useCallback(async (force = false) => {
    const request = ++serial.current;
    setRefreshing(true);
    if (!force) setCatalogs({});
    const backends: readonly string[] = purpose === 'titles' ? NATIVE_JUDGE_BACKEND_IDS : BUILTIN_BACKEND_IDS;
    try {
      await Promise.all(backends.map(async backend => {
        let catalog: ModelCatalog;
        try {
          const reply = await client.settings({type: 'models', query: {botId, backend, purpose, ...(force ? {refresh: true} : {})}});
          if (reply.kind !== 'models' || reply.catalog.backend !== backend) throw new Error(reply.kind === 'refused' ? reply.message : '模型目录暂不可用。');
          catalog = reply.catalog;
        } catch (failure) {
          catalog = {
            backend,
            state: 'unavailable',
            source: 'backend-provided',
            observedAt: new Date().toISOString(),
            models: [],
            titleEfforts: [],
            error: failure instanceof Error ? failure.message : '模型目录暂不可用。',
          };
        }
        if (request === serial.current) setCatalogs(current => ({...current, [backend]: catalog}));
      }));
    } finally {
      if (request === serial.current) setRefreshing(false);
    }
  }, [client, botId, purpose]);
  useEffect(() => {void refresh(); return () => {serial.current++;};}, [refresh]);
  return {catalogs, refreshing, refresh: () => refresh(true)};
}
