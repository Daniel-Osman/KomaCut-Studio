import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Cloud,
  CloudUpload,
  Combine,
  CopyPlus,
  Download,
  FilePlus2,
  FolderKanban,
  HardDrive,
  Pencil,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { ProjectSaveStatus, StoredProjectMeta } from '../utils/projectHelpers';
import { MergeProjectsPanel } from './MergeProjectsPanel';

interface ProjectManagerModalProps {
  isOpen: boolean;
  onClose: () => void;
  projects: StoredProjectMeta[];
  activeProjectId: string;
  activeProjectName: string;
  saveStateLabel: ProjectSaveStatus;
  saveErrorMsg?: string | null;
  serverReachable?: boolean;
  onSaveNow: () => Promise<void>;
  onSyncAllToServer?: () => Promise<{ synced: number; failed: number }>;
  onExportBackup?: () => Promise<void>;
  onImportBackup?: (file: File) => Promise<void>;
  onRenameActive: (newName: string) => Promise<void>;
  onSelectProject: (id: string) => Promise<void>;
  onCreateProject: (name: string, template: 'blank' | 'duplicate' | 'demo') => Promise<void>;
  onDeleteProject: (id: string) => Promise<void>;
  onMergeProjects?: (
    orderedProjectIds: string[],
    mergedName: string,
    gapSec: number,
    onProgress: (label: string) => void
  ) => Promise<void>;
}

export function ProjectManagerModal({
  isOpen,
  onClose,
  projects,
  activeProjectId,
  activeProjectName,
  saveStateLabel,
  saveErrorMsg,
  serverReachable = true,
  onSaveNow,
  onSyncAllToServer,
  onExportBackup,
  onImportBackup,
  onRenameActive,
  onSelectProject,
  onCreateProject,
  onDeleteProject,
  onMergeProjects,
}: ProjectManagerModalProps) {
  const backupInputRef = useRef<HTMLInputElement>(null);
  const [viewMode, setViewMode] = useState<'list' | 'merge'>('list');
  const [newName, setNewName] = useState('');
  const [renameDraft, setRenameDraft] = useState(activeProjectName);
  const [isBusy, setIsBusy] = useState(false);
  const [actionNotice, setActionNotice] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);

  useEffect(() => {
    setRenameDraft(activeProjectName);
  }, [activeProjectName, isOpen]);

  useEffect(() => {
    if (!isOpen) {
      setActionNotice(null);
      setViewMode('list');
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const localOnlyCount = projects.filter((p) => p.storageSource === 'local').length;
  const serverBackedCount = projects.filter(
    (p) => p.storageSource === 'server' || p.storageSource === 'both'
  ).length;

  const handleCreate = async (template: 'blank' | 'duplicate' | 'demo') => {
    setIsBusy(true);
    setActionNotice(null);
    try {
      await onCreateProject(newName, template);
      setNewName('');
      onClose();
    } finally {
      setIsBusy(false);
    }
  };

  const handleRename = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameDraft.trim()) return;
    setIsBusy(true);
    setActionNotice(null);
    try {
      await onRenameActive(renameDraft);
      setActionNotice({ tone: 'ok', text: 'Project renamed and synced.' });
    } finally {
      setIsBusy(false);
    }
  };

  const handleSyncAll = async () => {
    if (!onSyncAllToServer) return;
    setIsBusy(true);
    setActionNotice(null);
    try {
      const res = await onSyncAllToServer();
      if (res.failed > 0) {
        setActionNotice({
          tone: 'err',
          text: `Synced ${res.synced} project(s), ${res.failed} could not reach the server.`,
        });
      } else if (res.synced > 0) {
        setActionNotice({
          tone: 'ok',
          text: `Backed up ${res.synced} browser-only project(s) to the server.`,
        });
      } else {
        setActionNotice({
          tone: 'ok',
          text: 'All projects are already backed up on the server.',
        });
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleExportBackupClick = async () => {
    if (!onExportBackup) return;
    setIsBusy(true);
    setActionNotice(null);
    try {
      await onExportBackup();
      setActionNotice({
        tone: 'ok',
        text: 'Downloaded full .komacut backup with your script, cues, blurs, images, and audio.',
      });
    } catch (err) {
      setActionNotice({
        tone: 'err',
        text: err instanceof Error ? err.message : 'Backup export failed.',
      });
    } finally {
      setIsBusy(false);
    }
  };

  const handleImportBackupFile = async (file: File) => {
    if (!onImportBackup) return;
    setIsBusy(true);
    setActionNotice(null);
    try {
      await onImportBackup(file);
      setActionNotice({
        tone: 'ok',
        text: `Imported "${file.name}" and synced to server storage.`,
      });
    } catch (err) {
      setActionNotice({
        tone: 'err',
        text: err instanceof Error ? err.message : 'Could not restore backup file.',
      });
    } finally {
      setIsBusy(false);
    }
  };

  const formatUpdated = (ts: number) => {
    try {
      return new Date(ts).toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  };

  const statusText =
    saveStateLabel === 'saving'
      ? 'Saving & syncing...'
      : saveStateLabel === 'error'
        ? 'Save failed — retry'
        : saveStateLabel === 'local-only'
          ? 'Saved in browser only'
          : 'Synced to server + browser';

  const statusColor =
    saveStateLabel === 'saving'
      ? 'text-amber-400'
      : saveStateLabel === 'error'
        ? 'text-red-400'
        : saveStateLabel === 'local-only'
          ? 'text-amber-300'
          : 'text-emerald-400';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="project-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-xs"
    >
      <div className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-xl border border-zinc-800 bg-[#111114] p-6 shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 pb-4">
          <div className="flex items-center gap-2.5">
            <FolderKanban className="h-5 w-5 text-red-500" aria-hidden="true" />
            <div>
              <h2 id="project-modal-title" className="font-display text-lg font-semibold text-zinc-100">
                {viewMode === 'merge' ? 'Merge Episodes Into One Video' : 'Projects & Persistent Auto-Save'}
              </h2>
              <p className="text-xs text-zinc-400">
                {viewMode === 'merge'
                  ? 'Combine multiple episodes in order into a single compilation project with synced audio & YouTube chapters.'
                  : 'Projects and media auto-save to the server so clearing browser data or switching browsers keeps your work.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close project manager"
            onClick={onClose}
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {viewMode === 'merge' && onMergeProjects ? (
          <MergeProjectsPanel
            projects={projects}
            onCancel={() => setViewMode('list')}
            onMerge={async (ids, name, gapSec, onProgress) => {
              await onMergeProjects(ids, name, gapSec, onProgress);
              setViewMode('list');
              onClose();
            }}
          />
        ) : (
        <>

        {/* Save error / local-only warning banner */}
        {(saveStateLabel === 'error' || saveStateLabel === 'local-only' || !serverReachable) && (
          <div
            className={`mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3.5 py-2.5 text-xs ${
              saveStateLabel === 'error'
                ? 'border-red-800/70 bg-red-950/35 text-red-200'
                : 'border-amber-700/60 bg-amber-950/30 text-amber-200'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="truncate">
                {saveErrorMsg ||
                  'Server storage could not be reached. Your changes are safe in this browser until synced.'}
              </span>
            </div>
            <button
              type="button"
              disabled={isBusy}
              onClick={async () => {
                setIsBusy(true);
                setActionNotice(null);
                try {
                  await onSaveNow();
                } finally {
                  setIsBusy(false);
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-md bg-zinc-100 px-2.5 py-1 text-[11px] font-semibold text-zinc-950 hover:bg-zinc-300 disabled:opacity-40 whitespace-nowrap"
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              <span>Retry Sync</span>
            </button>
          </div>
        )}

        {/* Active Project Rename & Manual Save */}
        <form
          onSubmit={handleRename}
          className="mt-4 flex flex-col gap-2.5 rounded-lg border border-zinc-800 bg-zinc-950/75 p-4"
        >
          <div className="flex items-center justify-between text-xs">
            <label htmlFor="active-project-name-input" className="font-semibold text-zinc-200">
              Current Project
            </label>
            <span className={`font-mono-num text-[11px] ${statusColor}`}>
              {statusText}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              id="active-project-name-input"
              aria-label="Active project name"
              type="text"
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              className="min-w-[180px] flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 focus:border-zinc-600 focus:outline-none"
            />
            <button
              type="submit"
              disabled={isBusy || !renameDraft.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Rename</span>
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={async () => {
                setIsBusy(true);
                setActionNotice(null);
                try {
                  await onSaveNow();
                  setActionNotice({ tone: 'ok', text: 'Current project saved and synced.' });
                } finally {
                  setIsBusy(false);
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-100 px-3 py-2 text-xs font-semibold text-zinc-950 hover:bg-zinc-300 disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Save className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Save &amp; Sync</span>
            </button>
          </div>
        </form>

        {/* Full Portable Backup & Restore */}
        {(onExportBackup || onImportBackup || onSyncAllToServer) && (
          <div className="mt-4 flex flex-col gap-2.5 rounded-lg border border-zinc-800 bg-zinc-950/75 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-zinc-200">
                Portable Backup &amp; Server Recovery
              </span>
              <span className="font-mono-num text-[11px] text-zinc-400">
                {serverBackedCount} on server{localOnlyCount > 0 ? ` · ${localOnlyCount} browser-only` : ''}
              </span>
            </div>
            <p className="text-[11px] text-zinc-400">
              Download a single <code className="font-mono text-zinc-300">.komacut</code> file containing all pages, voice-over, BGM, blurs, script, and cues to move or archive safely.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {onExportBackup && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={handleExportBackupClick}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap shrink-0"
                >
                  <Download className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                  <span>Download Full Backup</span>
                </button>
              )}
              {onImportBackup && (
                <>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => backupInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap shrink-0"
                  >
                    <Upload className="h-3.5 w-3.5 text-zinc-300" aria-hidden="true" />
                    <span>Restore Backup</span>
                  </button>
                  <input
                    ref={backupInputRef}
                    type="file"
                    accept=".komacut,.json,application/json,application/octet-stream"
                    className="hidden"
                    aria-label="Restore project backup file"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleImportBackupFile(f);
                      e.target.value = '';
                    }}
                  />
                </>
              )}
              {onSyncAllToServer && localOnlyCount > 0 && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={handleSyncAll}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-amber-400 px-3 py-2 text-xs font-semibold text-zinc-950 hover:bg-amber-300 disabled:opacity-40 whitespace-nowrap shrink-0"
                >
                  <CloudUpload className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Sync All ({localOnlyCount})</span>
                </button>
              )}
            </div>
            {actionNotice && (
              <p
                className={`text-[11px] font-medium ${
                  actionNotice.tone === 'ok' ? 'text-emerald-400' : 'text-red-400'
                }`}
              >
                {actionNotice.text}
              </p>
            )}
          </div>
        )}

        {/* Create New Project */}
        <div className="mt-4 flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950/75 p-4">
          <label htmlFor="new-project-name-input" className="text-xs font-semibold text-zinc-200">
            Create New Project
          </label>
          <input
            id="new-project-name-input"
            aria-label="New project name"
            type="text"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="Project name (e.g. Berserk Ch. 002)..."
            className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-zinc-600 focus:outline-none"
          />
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => handleCreate('blank')}
              className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <FilePlus2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Create Blank Project</span>
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => handleCreate('duplicate')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <CopyPlus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Duplicate Current</span>
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => handleCreate('demo')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Sparkles className="h-3.5 w-3.5 text-red-400" aria-hidden="true" />
              <span>New from Demo</span>
            </button>
            {onMergeProjects && projects.length >= 2 && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => {
                  setActionNotice(null);
                  setViewMode('merge');
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-red-800/70 bg-red-950/35 px-3 py-2 text-xs font-semibold text-red-200 hover:bg-red-950/60 disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                <Combine className="h-3.5 w-3.5 text-red-400" aria-hidden="true" />
                <span>Merge Episodes</span>
              </button>
            )}
          </div>
        </div>

        {/* Saved Projects List */}
        <div className="mt-5 flex flex-col gap-2">
          <div className="flex items-center justify-between text-xs">
            <h3 className="font-semibold text-zinc-200">Saved Projects</h3>
            <span className="font-mono-num text-zinc-500">{projects.length} total</span>
          </div>

          <div className="flex max-h-[260px] flex-col gap-2 overflow-y-auto pr-1">
            {projects.map((proj) => {
              const isActive = proj.id === activeProjectId;
              const src = proj.storageSource ?? 'local';
              return (
                <div
                  key={proj.id}
                  data-testid={`project-row-${proj.id}`}
                  className={`flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 ${
                    isActive
                      ? 'border-red-700/70 bg-red-950/20'
                      : 'border-zinc-800 bg-zinc-950/60'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-xs font-semibold text-zinc-100">
                        {proj.name}
                      </span>
                      {isActive && (
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-red-400 shrink-0">
                          <Check className="h-3 w-3" aria-hidden="true" />
                          Active
                        </span>
                      )}
                      {src === 'both' || src === 'server' ? (
                        <span
                          title={
                            src === 'both'
                              ? 'Saved on server and cached in this browser'
                              : 'Saved on server (ready to open on any browser)'
                          }
                          className="inline-flex items-center gap-1 text-[10px] font-medium text-emerald-400 shrink-0"
                        >
                          <Cloud className="h-3 w-3" aria-hidden="true" />
                          {src === 'both' ? 'Synced' : 'Server'}
                        </span>
                      ) : (
                        <span
                          title="Only in this browser — click Sync All to back up to server"
                          className="inline-flex items-center gap-1 text-[10px] font-medium text-amber-300 shrink-0"
                        >
                          <HardDrive className="h-3 w-3" aria-hidden="true" />
                          Browser only
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 font-mono-num text-[11px] text-zinc-400">
                      {proj.pageCount} pages · {proj.cueCount} cues · {formatUpdated(proj.updatedAt)}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {!isActive && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={async () => {
                          setIsBusy(true);
                          try {
                            await onSelectProject(proj.id);
                            onClose();
                          } finally {
                            setIsBusy(false);
                          }
                        }}
                        className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-40"
                      >
                        Open
                      </button>
                    )}
                    {projects.length > 1 && (
                      <button
                        type="button"
                        disabled={isBusy}
                        aria-label={`Delete project '${proj.name}'`}
                        onClick={async () => {
                          setIsBusy(true);
                          try {
                            await onDeleteProject(proj.id);
                          } finally {
                            setIsBusy(false);
                          }
                        }}
                        className="rounded-lg border border-zinc-800 bg-zinc-900 p-1.5 text-zinc-400 hover:border-red-800 hover:text-red-400 disabled:opacity-40"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        </>
        )}
      </div>
    </div>
  );
}
