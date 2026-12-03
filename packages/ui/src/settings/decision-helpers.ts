import {DECISION_API_PROVIDERS} from '@vonvon/protocol';

export const isDecisionApiProvider = (provider: string): provider is (typeof DECISION_API_PROVIDERS)[number] =>
  DECISION_API_PROVIDERS.some(id => id === provider);

export function formatEffortLabel(effort: string): string {
  switch (effort) {
    case 'none':
    case 'off':
      return '关闭思考';
    case 'minimal':
      return '极低';
    case 'low':
      return '低 · low';
    case 'medium':
      return '中 · medium';
    case 'high':
      return '高 · high';
    case 'xhigh':
      return '超高 · xhigh';
    case 'max':
      return '最高 · max';
    case 'ultra':
      return '极深 · ultra';
    default:
      return effort;
  }
}

export function formatEffortShort(effort: string): string {
  switch (effort) {
    case 'none':
    case 'off':
      return '关闭';
    case 'minimal':
      return '极低';
    case 'low':
      return '低';
    case 'medium':
      return '中';
    case 'high':
      return '高';
    case 'xhigh':
      return '超高';
    case 'max':
      return '最高';
    case 'ultra':
      return '极深';
    default:
      return effort;
  }
}
