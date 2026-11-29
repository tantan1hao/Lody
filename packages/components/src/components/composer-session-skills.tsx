import type { ReactNode } from 'react';
import {
  Bug,
  Check,
  ChevronDown,
  GitFork,
  Layers,
  MessageCircleQuestion,
  SlidersHorizontal,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import type { ComposerSessionSkill } from '@/lib/composer-session-skill';

const SKILLS: ReadonlyArray<{
  id: ComposerSessionSkill;
  icon: ReactNode;
  labelKey: string;
  labelFallback: string;
  descriptionKey: string;
  descriptionFallback: string;
}> = [
  {
    id: 'plan',
    icon: <GitFork className="h-3.5 w-3.5" />,
    labelKey: 'chat.sessionSkill.plan',
    labelFallback: 'Plan',
    descriptionKey: 'chat.sessionSkill.planDescription',
    descriptionFallback: 'Generate an implementation plan',
  },
  {
    id: 'debug',
    icon: <Bug className="h-3.5 w-3.5" />,
    labelKey: 'chat.sessionSkill.debug',
    labelFallback: 'Debug',
    descriptionKey: 'chat.sessionSkill.debugDescription',
    descriptionFallback: 'Pinpoint the root cause of an issue',
  },
  {
    id: 'multitask',
    icon: <Layers className="h-3.5 w-3.5" />,
    labelKey: 'chat.sessionSkill.multitask',
    labelFallback: 'Multitask',
    descriptionKey: 'chat.sessionSkill.multitaskDescription',
    descriptionFallback: 'Split work across parallel sessions',
  },
  {
    id: 'ask',
    icon: <MessageCircleQuestion className="h-3.5 w-3.5" />,
    labelKey: 'chat.sessionSkill.ask',
    labelFallback: 'Ask',
    descriptionKey: 'chat.sessionSkill.askDescription',
    descriptionFallback: 'Answer without making edits',
  },
];

export function ComposerSessionSkills({
  availableSkills,
  activeSkill,
  disabled = false,
  onSelect,
}: {
  /** When set, only these skills render. Empty/undefined hides the row. */
  availableSkills?: readonly ComposerSessionSkill[];
  activeSkill?: ComposerSessionSkill | null;
  disabled?: boolean;
  onSelect: (skill: ComposerSessionSkill) => void;
}) {
  const { t } = useTranslation();
  const skills =
    availableSkills === undefined
      ? SKILLS
      : SKILLS.filter((skill) => availableSkills.includes(skill.id));

  if (skills.length === 0) {
    return null;
  }

  // 一个中性灰的「模式」小胶囊（原来是输入框顶上一排四个彩色按钮）。
  // 选了某个模式就显示它的名字；菜单项功能和原来的按钮完全一样。
  const active = skills.find((skill) => skill.id === activeSkill) ?? null;
  const menuLabel = t('chat.sessionSkill.menu', 'Mode');
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={menuLabel}
          data-composer-session-skills=""
          className={cn(
            'inline-flex h-7 shrink-0 select-none items-center gap-1 rounded-full px-2.5 text-xs font-medium',
            'text-muted-foreground transition-colors hover:bg-gray-button hover:text-foreground',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
            'disabled:cursor-not-allowed disabled:opacity-50',
            active ? 'bg-gray-button text-foreground' : 'bg-transparent'
          )}
        >
          {active ? active.icon : <SlidersHorizontal className="h-3.5 w-3.5" />}
          {/* 手机上底部一行很挤：没选模式时只留图标，把位置让给模型名。 */}
          <span className={cn(!active && 'hidden sm:inline')}>
            {active ? t(active.labelKey, active.labelFallback) : menuLabel}
          </span>
          <ChevronDown className={cn('h-3 w-3 opacity-60', !active && 'hidden sm:inline')} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="min-w-[220px]">
        {skills.map((skill) => {
          const label = t(skill.labelKey, skill.labelFallback);
          const description = t(skill.descriptionKey, skill.descriptionFallback);
          const selected = activeSkill === skill.id;
          return (
            <DropdownMenuItem
              key={skill.id}
              aria-label={label}
              onSelect={() => onSelect(skill.id)}
              className="items-start gap-2.5"
            >
              <span className="mt-0.5 text-muted-foreground">{skill.icon}</span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm text-foreground">{label}</span>
                <span className="text-xs text-muted-foreground">{description}</span>
              </span>
              {selected ? <Check className="mt-0.5 h-3.5 w-3.5 text-foreground" /> : null}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
