import { ChevronDown, Film, FolderKanban } from 'lucide-react';
import type { ProjectSaveStatus, WorkspaceTab } from '../utils/projectHelpers';

export type { WorkspaceTab };

export interface TopBarRenderIndicator {
  status: 'idle' | 'rendering' | 'encoding' | 'watching' | 'done' | 'error';
  progressPct: number;
  statusText?: string;
}

interface TopBarProps {
  activeTab: WorkspaceTab;
  onTabChange: (tab: WorkspaceTab) => void;
  onOpenRender: () => void;
  canRender: boolean;
  projectName: string;
  saveStatus: ProjectSaveStatus;
  onOpenProjects: () => void;
  renderIndicator?: TopBarRenderIndicator;
}

const NAV_ITEMS: { id: WorkspaceTab; label: string }[] = [
  { id: 'import', label: 'Import & Order' },
  { id: 'blur', label: 'Blur Tool' },
  { id: 'sync', label: 'Voice Sync' },
  { id: 'preview', label: 'Studio Preview' },
];

export function TopBar({
  activeTab,
  onTabChange,
  onOpenRender,
  canRender,
  projectName,
  saveStatus,
  onOpenProjects,
  renderIndicator,
}: TopBarProps) {
  const rStatus = renderIndicator?.status ?? 'idle';
  const isRenderBusy =
    rStatus === 'rendering' || rStatus === 'encoding' || rStatus === 'watching';
  const isRenderReady = rStatus === 'done';

  let renderBtnLabel = 'Render Video';
  let renderBtnClass =
    'bg-red-600 text-white hover:bg-red-700';

  if (isRenderBusy) {
    renderBtnLabel =
      rStatus === 'watching'
        ? 'AI Watching...'
        : rStatus === 'encoding'
          ? 'Muxing MP4...'
          : `Rendering ${renderIndicator?.progressPct ?? 0}%`;
    renderBtnClass =
      'bg-amber-500 text-zinc-950 hover:bg-amber-400 animate-pulse';
  } else if (isRenderReady) {
    renderBtnLabel = 'Render Ready';
    renderBtnClass =
      'bg-emerald-500 text-zinc-950 hover:bg-emerald-400';
  } else if (rStatus === 'error') {
    renderBtnLabel = 'Render Error';
    renderBtnClass =
      'bg-red-900 text-red-100 border border-red-600 hover:bg-red-800';
  }

  return (
    <header className="w-full border-b border-zinc-800 bg-[#0d0d10]">
      <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-4 px-6 py-3.5">
        <div className="flex items-center gap-3 min-w-0">
          <a
            href="#preview"
            onClick={(e) => {
              e.preventDefault();
              onTabChange('preview');
            }}
            className="font-display text-lg font-bold tracking-tight text-zinc-100 whitespace-nowrap shrink-0"
          >
            KomaCut Studio
          </a>

          <button
            type="button"
            onClick={onOpenProjects}
            aria-label={`Manage projects (${projectName})`}
            data-testid="project-switcher-btn"
            className="inline-flex max-w-[230px] items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/90 px-3 py-1.5 text-xs font-medium text-zinc-200 transition-colors hover:border-zinc-700 hover:bg-zinc-800 shrink-0"
          >
            <FolderKanban className="h-3.5 w-3.5 text-red-400 shrink-0" aria-hidden="true" />
            <span className="truncate">{projectName}</span>
            <span
              data-testid="project-save-status"
              className={`font-mono-num text-[10px] shrink-0 ${
                saveStatus === 'saving'
                  ? 'text-amber-400'
                  : saveStatus === 'error'
                    ? 'text-red-400'
                    : saveStatus === 'local-only'
                      ? 'text-amber-300'
                      : 'text-emerald-400'
              }`}
            >
              {saveStatus === 'saving'
                ? 'Saving'
                : saveStatus === 'error'
                  ? 'Save error'
                  : saveStatus === 'local-only'
                    ? 'Local only'
                    : 'Saved'}
            </span>
            <ChevronDown className="h-3 w-3 text-zinc-400 shrink-0" aria-hidden="true" />
          </button>
        </div>

        <nav aria-label="Studio workspace" className="flex items-center gap-6 overflow-x-auto">
          {NAV_ITEMS.map((item) => {
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onTabChange(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`relative py-1.5 text-sm font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-red-500 ${
                  isActive
                    ? 'text-white'
                    : 'text-zinc-400 hover:text-zinc-100'
                }`}
              >
                {item.label}
                {isActive && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-0 -bottom-[15px] h-0.5 bg-red-600"
                  />
                )}
              </button>
            );
          })}
        </nav>

        <div className="flex items-center shrink-0">
          <button
            type="button"
            onClick={onOpenRender}
            disabled={!canRender && !isRenderBusy && !isRenderReady}
            data-testid="topbar-render-btn"
            className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-500 ${renderBtnClass}`}
          >
            <Film className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="font-mono-num">{renderBtnLabel}</span>
          </button>
        </div>
      </div>
    </header>
  );
}
