import {
  BadgeCheck,
  Bell,
  Captions,
  Clapperboard,
  Clock,
  Film,
  FileText,
  GitBranch,
  Globe,
  Image,
  Mic,
  MousePointerClick,
  Music,
  ShieldCheck,
  Sparkles,
  Timer,
  Variable,
  Webhook,
  Youtube,
  Box,
  type LucideIcon,
} from 'lucide-react';
import type { NodeCategory } from '@studio/node-registry';

/** Maps the icon names declared in the node registry to lucide components (tree-shaken). */
const ICONS: Record<string, LucideIcon> = {
  BadgeCheck,
  Bell,
  Captions,
  Clapperboard,
  Clock,
  Film,
  FileText,
  GitBranch,
  Globe,
  Image,
  Mic,
  MousePointerClick,
  Music,
  ShieldCheck,
  Sparkles,
  Timer,
  Variable,
  Webhook,
  Youtube,
};

export function NodeIcon({ name, className }: { name: string; className?: string }) {
  const Icon = ICONS[name] ?? Box;
  return <Icon className={className} aria-hidden />;
}

export const CATEGORY_COLORS: Record<NodeCategory, string> = {
  trigger: '#FF6D5A',
  ai: '#A78BFA',
  video: '#4C9AFF',
  publishing: '#F0524F',
  logic: '#F5A524',
  utility: '#3DD68C',
};
