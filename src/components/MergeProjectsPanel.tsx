import { useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  CheckSquare,
  Combine,
  Loader2,
  Square,
} from 'lucide-react';
import type { StoredProjectMeta } from '../utils/projectHelpers';
import { suggestMergedProjectName } from '../utils/projectMerge';

interface MergeProjectsPanelProps {
  projects: StoredProjectMeta[];
  onCancel: () => void;
  onMerge: (
    orderedProjectIds: string[],
    mergedName: string,
    gapSec: number,
    onProgress: (label: string) => void
  ) => Promise<void>;
}

const GAP_OPTIONS = [0, 0.5, 1, 2, 3] as const;

export function MergeProjectsPanel({
  projects,
  onCancel,
  onMerge,
}: MergeProjectsPanelProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [customName, setCustomName] = useState('');
  const [gapSec, setGapSec] = useState<number>(1);
  const [isMerging, setIsMerging] = useState(false);
  const [progressLabel, setProgressLabel] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const projectById = useMemo(() => {
    const map = new Map<string, StoredProjectMeta>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);

  const selectedProjects = useMemo(
    () => selectedIds.map((id) => projectById.get(id)).filter((p): p is StoredProjectMeta => Boolean(p)),
    [selectedIds, projectById]
  );

  const totalPages = useMemo(
    () => selectedProjects.reduce((sum, p) => sum + p.pageCount, 0),
    [selectedProjects]
  );
  const totalCues = useMemo(
    () => selectedProjects.reduce((sum, p) => sum + p.cueCount, 0),
    [selectedProjects]
  );

  const suggestedName = useMemo(
    () => suggestMergedProjectName(selectedProjects.map((p) => p.name)),
    [selectedProjects]
  );

  const toggleProject = (id: string) => {
    setErrorMsg(null);
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const moveItem = (idx: number, direction: -1 | 1) => {
    setSelectedIds((prev) => {
      const target = idx + direction;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };

  const handleSubmit = async () => {
    if (selectedIds.length < 2) {
      setErrorMsg('Select at least 2 episodes to combine.');
      return;
    }
    setIsMerging(true);
    setErrorMsg(null);
    setProgressLabel('Preparing episodes...');
    try {
      await onMerge(selectedIds, customName.trim() || suggestedName, gapSec, (label) => {
        setProgressLabel(label);
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to merge episodes.');
      setIsMerging(false);
      setProgressLabel(null);
    }
  };

  return (
    <div className="mt-4 flex flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          disabled={isMerging}
          onClick={onCancel}
          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Back to Projects</span>
        </button>
        <span className="font-mono-num text-[11px] text-zinc-400">
          Original episodes stay untouched
        </span>
      </div>

      {/* Step 1: Select episodes */}
      <div className="flex flex-col gap-2 rounded-lg border border-zinc-800 bg-zinc-950/75 p-4">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-zinc-200">
            1. Select Episodes to Combine
          </span>
          <span className="font-mono-num text-[11px] text-zinc-400">
            {selectedIds.length} selected
          </span>
        </div>

        <div className="flex max-h-[190px] flex-col gap-1.5 overflow-y-auto pr-1">
          {projects.map((proj) => {
            const orderIdx = selectedIds.indexOf(proj.id);
            const checked = orderIdx !== -1;
            return (
              <button
                key={proj.id}
                type="button"
                disabled={isMerging}
                onClick={() => toggleProject(proj.id)}
                className={`flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-left transition-colors ${
                  checked
                    ? 'border-red-700/70 bg-red-950/25 text-zinc-100'
                    : 'border-zinc-800 bg-zinc-900/50 text-zinc-300 hover:border-zinc-700 hover:bg-zinc-900'
                }`}
              >
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  {checked ? (
                    <CheckSquare className="h-4 w-4 shrink-0 text-red-400" aria-hidden="true" />
                  ) : (
                    <Square className="h-4 w-4 shrink-0 text-zinc-500" aria-hidden="true" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-semibold">{proj.name}</div>
                    <div className="font-mono-num text-[11px] text-zinc-400">
                      {proj.pageCount} pages · {proj.cueCount} cues
                    </div>
                  </div>
                </div>
                {checked && (
                  <span className="font-mono-num shrink-0 rounded bg-red-950/70 px-2 py-0.5 text-[10px] font-semibold text-red-300">
                    Ep {orderIdx + 1}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Step 2: Reorder selected episodes */}
      {selectedProjects.length > 0 && (
        <div className="flex flex-col gap-2 rounded-lg border border-zinc-800 bg-zinc-950/75 p-4">
          <span className="text-xs font-semibold text-zinc-200">
            2. Episode Playback Order
          </span>
          <div className="flex flex-col gap-1.5">
            {selectedProjects.map((proj, idx) => (
              <div
                key={proj.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 py-2"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <span className="font-mono-num shrink-0 text-[11px] font-semibold text-red-400">
                    {idx + 1}.
                  </span>
                  <span className="truncate text-xs text-zinc-100">{proj.name}</span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    disabled={isMerging || idx === 0}
                    aria-label={`Move ${proj.name} up`}
                    onClick={() => moveItem(idx, -1)}
                    className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30"
                  >
                    <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    disabled={isMerging || idx === selectedProjects.length - 1}
                    aria-label={`Move ${proj.name} down`}
                    onClick={() => moveItem(idx, 1)}
                    className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30"
                  >
                    <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Step 3: Name & pause gap */}
      <div className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950/75 p-4">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="merged-project-name-input" className="text-xs font-semibold text-zinc-200">
            3. Compilation Project Name
          </label>
          <input
            id="merged-project-name-input"
            type="text"
            disabled={isMerging}
            value={customName}
            onChange={(e) => setCustomName(e.target.value)}
            placeholder={suggestedName}
            className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-zinc-600 focus:outline-none disabled:opacity-50"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-zinc-300">Pause between episodes</span>
          <div className="flex items-center gap-1.5">
            {GAP_OPTIONS.map((g) => (
              <button
                key={g}
                type="button"
                disabled={isMerging}
                onClick={() => setGapSec(g)}
                className={`rounded-md border px-2.5 py-1 font-mono-num text-[11px] font-medium transition-colors ${
                  gapSec === g
                    ? 'border-red-600 bg-red-600 text-white'
                    : 'border-zinc-700 bg-zinc-900 text-zinc-300 hover:bg-zinc-800'
                }`}
              >
                {g}s
              </button>
            ))}
          </div>
        </div>

        <p className="font-mono-num text-[11px] text-zinc-400">
          Combined total: {totalPages} pages · {totalCues} cues · auto YouTube episode chapters preserved
        </p>

        {errorMsg && <p className="text-[11px] font-medium text-red-400">{errorMsg}</p>}
        {progressLabel && (
          <div className="flex items-center gap-2 text-[11px] font-medium text-amber-300">
            <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" aria-hidden="true" />
            <span>{progressLabel}</span>
          </div>
        )}

        <button
          type="button"
          disabled={isMerging || selectedIds.length < 2}
          onClick={handleSubmit}
          className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-red-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-40"
        >
          {isMerging ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              <span>Merging Episodes...</span>
            </>
          ) : (
            <>
              <Combine className="h-4 w-4" aria-hidden="true" />
              <span>
                Merge {selectedIds.length >= 2 ? `${selectedIds.length} Episodes` : 'Selected Episodes'} Into New Project
              </span>
            </>
          )}
        </button>
      </div>
    </div>
  );
}
