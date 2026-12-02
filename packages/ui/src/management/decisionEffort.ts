import {defaultBackendDecisionEffort, recommendedDecisionEffort} from '@vonvon/protocol';
import {formatEffortLabel} from '../settings/decision-helpers';

type Choice = {value: string; label: string; recommended?: boolean; disabled?: boolean};

/** Recommendations follow explicit capabilities; never displays an ambiguous "follow default" option. */
export function effortChoices({provider, model, stored, efforts, custom = false, catalogReady}: {
  provider: string; model: string; stored?: string; efforts: readonly string[]; custom?: boolean; catalogReady: boolean;
}): {value: string; options: Choice[]; recommended: string | undefined} {
  const claude = provider === 'claude-agent';
  const known = !custom && catalogReady;
  const recommended = claude ? '' : known ? recommendedDecisionEffort(efforts) : undefined;
  const effective = stored ?? (claude ? '' : efforts.length ? defaultBackendDecisionEffort(provider, model, known ? efforts : undefined) : undefined);
  const options: Choice[] = [
    ...(claude ? [{value: '', label: '关闭思考', recommended: true}] : []),
    ...efforts.map(effort => ({value: effort, label: formatEffortLabel(effort), recommended: effort === recommended})),
  ];
  if (effective !== undefined && effective !== '' && !options.some(option => option.value === effective)) {
    options.push({value: effective, label: formatEffortLabel(effective), disabled: true});
  }
  return {value: effective ?? (options[0]?.value ?? ''), options, recommended};
}
