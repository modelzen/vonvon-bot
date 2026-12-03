import {Blocks, Globe} from 'lucide-react';
import {isDecisionApiProvider} from './decision-helpers';

/** Official brand mark for every built-in Provider & Decision service. */
export function ProviderIcon({provider, size = 18, className = ''}: {provider: string; size?: number; className?: string}) {
  const key = provider === 'codex' ? 'codex-appserver'
    : provider === 'claude' ? 'claude-agent'
      : provider === 'antigravity' ? 'antigravity-acp'
        : provider === 'dsh' ? 'dsh-acp'
          : provider;

  if (key === 'codex-appserver') {
    return <img className={`provider-brand-img ${className}`.trim()} src="./agent-icons/codex-light.png" width={size} height={size} alt=""/>;
  }
  if (key === 'claude-agent') {
    return <img className={`provider-brand-img ${className}`.trim()} src="./agent-icons/claude-code.svg" width={size} height={size} alt=""/>;
  }
  if (key === 'antigravity-acp') {
    return <img className={`provider-brand-img ${className}`.trim()} src="./agent-icons/antigravity.svg" width={size} height={size} alt=""/>;
  }
  if (key === 'dsh-acp') {
    return <img className={`provider-brand-img ${className}`.trim()} src="./agent-icons/deepseek-harness.svg" width={size} height={size} alt=""/>;
  }
  if (key === 'typesafe') {
    return <img className={`provider-brand-img ${className}`.trim()} src="./agent-icons/typesafe.png" width={size} height={size} alt=""/>;
  }
  if (key === 'vercel') {
    return (
      <svg className={`provider-brand-svg ${className}`.trim()} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M12 4.5L20.5 19H3.5L12 4.5Z" fill="currentColor"/>
      </svg>
    );
  }
  if (key === 'openrouter') {
    return <span className={`provider-brand-letter ${className}`.trim()} style={{width: size, height: size}} aria-hidden="true">OR</span>;
  }
  if (key === 'custom') {
    return <Globe size={Math.max(13, size - 2)} className={`provider-brand-svg ${className}`.trim()} aria-hidden="true"/>;
  }
  if (isDecisionApiProvider(key)) {
    return <span className={`provider-brand-letter ${className}`.trim()} style={{width: size, height: size}} aria-hidden="true">J</span>;
  }
  return <Blocks size={size} className={className} aria-hidden="true"/>;
}

const VENDOR_COLORS: Readonly<Record<string, string>> = {
  OpenAI: '#10a37f',
  Anthropic: '#d97757',
  Google: '#4285f4',
  DeepSeek: '#4d6bfe',
  Kimi: '#111827',
  'Zhipu GLM': '#3b82f6',
  Qwen: '#6366f1',
  MiniMax: '#ef4444',
  xAI: '#18181b',
  Meta: '#0668e1',
  OpenRouter: '#64748b',
};

/** Brand mark shown beside models inside pickers; uses official provider assets whenever available. */
export function VendorMark({vendor, fallbackProvider, size = 15}: {vendor?: string; fallbackProvider: string; size?: number}) {
  if (!vendor) return <ProviderIcon provider={fallbackProvider} size={size}/>;
  if (vendor === 'OpenAI') return <ProviderIcon provider="codex-appserver" size={size}/>;
  if (vendor === 'Anthropic') return <ProviderIcon provider="claude-agent" size={size}/>;
  if (vendor === 'DeepSeek') return <ProviderIcon provider="dsh-acp" size={size}/>;
  if (vendor === 'Google') return <ProviderIcon provider="antigravity-acp" size={size}/>;
  const color = VENDOR_COLORS[vendor];
  if (!color) return <ProviderIcon provider={fallbackProvider} size={size}/>;
  return (
    <span
      className="vendor-mark-dot"
      style={{width: size, height: size, ['--vendor-color' as string]: color}}
      aria-hidden="true"
    >
      {vendor.slice(0, 1).toUpperCase()}
    </span>
  );
}
