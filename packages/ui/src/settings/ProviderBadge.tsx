import {useId} from 'react';
import {Blocks, Globe, Sparkles} from 'lucide-react';
import {isDecisionApiProvider} from './decision-helpers';

/** Crisp brand mark for every built-in Provider & Decision service (inspired by Magpie). */
export function ProviderIcon({provider, size = 18, className = ''}: {provider: string; size?: number; className?: string}) {
  const gradId = useId();
  const key = provider === 'codex' ? 'codex-appserver'
    : provider === 'claude' ? 'claude-agent'
      : provider === 'antigravity' ? 'antigravity-acp'
        : provider === 'opencode' ? 'opencode-acp'
          : provider === 'dsh' ? 'dsh-acp'
            : provider;

  if (key === 'codex-appserver') {
    return <img className={`provider-brand-img ${className}`.trim()} src="./agent-icons/codex-light.png" width={size} height={size} alt=""/>;
  }
  if (key === 'claude-agent') {
    return <img className={`provider-brand-img ${className}`.trim()} src="./agent-icons/claude-code.svg" width={size} height={size} alt=""/>;
  }
  if (key === 'antigravity-acp') {
    return (
      <svg className={`provider-brand-svg ${className}`.trim()} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <defs>
          <linearGradient id={gradId} x1="3" y1="20" x2="21" y2="4" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#4285F4"/>
            <stop offset="50%" stopColor="#9B72CB"/>
            <stop offset="100%" stopColor="#EA4335"/>
          </linearGradient>
        </defs>
        <path d="M5.2 19.2C7.8 11.4 10.1 4.8 12 4.8c1.9 0 4.2 6.6 6.8 14.4" stroke={`url(#${gradId})`} strokeWidth="2.8" strokeLinecap="round"/>
        <path d="M8.6 15.2c1.4-1.5 5.4-1.5 6.8 0" stroke={`url(#${gradId})`} strokeWidth="2.2" strokeLinecap="round" opacity="0.85"/>
      </svg>
    );
  }
  if (key === 'opencode-acp') {
    return (
      <svg className={`provider-brand-svg ${className}`.trim()} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="4.5" y="3.5" width="15" height="17" rx="2.5" stroke="currentColor" strokeWidth="2.4"/>
        <rect x="9" y="8" width="6" height="8" rx="1" fill="currentColor" opacity="0.22"/>
      </svg>
    );
  }
  if (key === 'dsh-acp') {
    return (
      <svg className={`provider-brand-svg ${className}`.trim()} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="9.2" fill="#4D6BFE" opacity="0.14"/>
        <path d="M5.5 13.4c1.7-3.4 5.1-5.4 8.7-4.8 2.1.3 3.5 1.7 4.3 3.4-1.5 2.7-4.3 4.5-7.6 4.5-2.1 0-4-.9-5.4-3.1Z" stroke="#4D6BFE" strokeWidth="2.1" strokeLinejoin="round"/>
        <circle cx="14.2" cy="11.6" r="1.2" fill="#4D6BFE"/>
      </svg>
    );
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

/** Small vendor dot/mark shown beside models inside the Magpie-style picker list. */
export function VendorMark({vendor, fallbackProvider, size = 15}: {vendor?: string; fallbackProvider: string; size?: number}) {
  if (!vendor || vendor === 'OpenAI' && fallbackProvider === 'codex-appserver' || vendor === 'Anthropic' && fallbackProvider === 'claude-agent' || vendor === 'DeepSeek' && fallbackProvider === 'dsh-acp') {
    return <ProviderIcon provider={fallbackProvider} size={size}/>;
  }
  const color = VENDOR_COLORS[vendor];
  if (!color) return <ProviderIcon provider={fallbackProvider} size={size}/>;
  if (vendor === 'Google') return <Sparkles size={size - 1} style={{color}} aria-hidden="true"/>;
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
