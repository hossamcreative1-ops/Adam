/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */
import React, { useEffect, useState } from 'react';
import { Download, Moon, Sun, WifiOff } from 'lucide-react';
import type { User } from 'firebase/auth';
import { getWorkspaceAccessToken, signInWithGooglePopup, signOutUser, subscribeAuth } from './lib/firebase';
import { usePWAInstall } from './hooks/usePWAInstall';
import { useOnlineStatus } from './hooks/useOnlineStatus';
import { loadLocalCache, saveLocalCache } from './utils/offlineStore';
import type { ClientRecord, CoachMessage, FinanceSnapshot, LifeOsState, TabKey } from './types/lifeos';
import { TopBar } from './components/TopBar';
import { RoadmapView } from './components/RoadmapView';
import { ClientsAndQuotesView } from './components/ClientsAndQuotesView';
import { BrandAndSfxStudioView } from './components/BrandAndSfxStudioView';
import { ContentAndAiView } from './components/ContentAndAiView';
import { FinanceNotesWorkspaceView } from './components/FinanceNotesWorkspaceView';

export default function App() {
  const [activeTab, setActiveTab] = useState<TabKey>('roadmap');
  const [state, setState] = useState<LifeOsState>(() => loadLocalCache());
  const [user, setUser] = useState<User | null>(null);
  const [idToken, setIdToken] = useState<string | null>(null);
  const [workspaceToken, setWorkspaceToken] = useState<string | null>(() => getWorkspaceAccessToken());
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [isDark, setIsDark] = useState(true);
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  const isOnline = useOnlineStatus();
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();

  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDark);
  }, [isDark]);

  useEffect(() => {
    saveLocalCache(state);
  }, [state]);

  useEffect(() => {
    const unsub = subscribeAuth(async (firebaseUser) => {
      setUser(firebaseUser);
      if (firebaseUser) {
        setWorkspaceToken(getWorkspaceAccessToken());
        try {
          const token = await firebaseUser.getIdToken();
          setIdToken(token);
          const res = await fetch('/api/lifeos/bootstrap', {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (res.ok) {
            const data = await res.json();
            setState((prev) => ({
              tasks: data.tasks ?? prev.tasks,
              clients: data.clients ?? prev.clients,
              content: data.content ?? prev.content,
              notes: data.notes ?? prev.notes,
              finance: data.finance ?? prev.finance,
              checkpoints:
                Array.isArray(data.checkpoints) && data.checkpoints.length > 0
                  ? data.checkpoints
                  : prev.checkpoints,
              coachHistory:
                Array.isArray(data.coachHistory) && data.coachHistory.length > 0
                  ? data.coachHistory
                  : prev.coachHistory,
            }));
          }
        } catch {
          // Keep offline cache active
        }
      } else {
        setIdToken(null);
        setWorkspaceToken(null);
      }
    });
    return () => unsub();
  }, []);

  const handleSignIn = async () => {
    setIsSigningIn(true);
    try {
      const { user: signedUser, idToken: freshToken, accessToken } = await signInWithGooglePopup();
      setUser(signedUser);
      setIdToken(freshToken);
      setWorkspaceToken(accessToken);
    } catch (err) {
      console.error('Google Sign-In failed:', err);
    } finally {
      setIsSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    await signOutUser();
    setUser(null);
    setIdToken(null);
    setWorkspaceToken(null);
  };

  const authHeaders = () => ({
    'Content-Type': 'application/json',
    ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
  });

  const handleToggleTask = async (taskId: number, completed: boolean) => {
    setState((prev) => ({
      ...prev,
      tasks: prev.tasks.map((t) => (t.id === taskId ? { ...t, completed } : t)),
    }));
    if (idToken && isOnline) {
      await fetch(`/api/lifeos/tasks/${taskId}`, {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify({ completed }),
      }).catch(() => {});
    }
  };

  const handleAddTask = async (input: {
    weekNumber: number;
    dayRange: string;
    title: string;
    deliverable: string;
    track: string;
    estimatedMins: number;
    notes?: string;
  }) => {
    const tempId = Date.now();
    setState((prev) => ({
      ...prev,
      tasks: [...prev.tasks, { ...input, id: tempId, completed: false }],
    }));
    if (idToken && isOnline) {
      const res = await fetch('/api/lifeos/tasks', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(input),
      }).catch(() => null);
      if (res?.ok) {
        const created = await res.json();
        setState((prev) => ({
          ...prev,
          tasks: prev.tasks.map((t) => (t.id === tempId ? created : t)),
        }));
      }
    }
  };

  const handleSaveClient = async (client: Omit<ClientRecord, 'id'> & { id?: number }) => {
    if (client.id) {
      setState((prev) => ({
        ...prev,
        clients: prev.clients.map((c) => (c.id === client.id ? { ...c, ...client, id: c.id } : c)),
      }));
    } else {
      const tempId = Date.now();
      setState((prev) => ({
        ...prev,
        clients: [{ ...client, id: tempId }, ...prev.clients],
      }));
    }
    if (idToken && isOnline) {
      const res = await fetch('/api/lifeos/clients', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(client),
      }).catch(() => null);
      if (res?.ok && !client.id) {
        const saved = await res.json();
        setState((prev) => ({
          ...prev,
          clients: [saved, ...prev.clients.filter((c) => c.name !== saved.name || c.id === saved.id)],
        }));
      }
    }
  };

  const handleDeleteClient = async (clientId: number) => {
    setState((prev) => ({
      ...prev,
      clients: prev.clients.filter((c) => c.id !== clientId),
    }));
    if (idToken && isOnline) {
      await fetch(`/api/lifeos/clients/${clientId}`, {
        method: 'DELETE',
        headers: authHeaders(),
      }).catch(() => {});
    }
  };

  const handleCreateContent = async (item: {
    title: string;
    pillar: string;
    format: string;
    platform: string;
    status: string;
    hookText?: string | null;
    scheduledDay?: string | null;
  }) => {
    const tempId = Date.now();
    setState((prev) => ({
      ...prev,
      content: [{ ...item, id: tempId }, ...prev.content],
    }));
    if (idToken && isOnline) {
      const res = await fetch('/api/lifeos/content', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(item),
      }).catch(() => null);
      if (res?.ok) {
        const created = await res.json();
        setState((prev) => ({
          ...prev,
          content: prev.content.map((c) => (c.id === tempId ? created : c)),
        }));
      }
    }
  };

  const handleUpdateContentStatus = async (id: number, status: string) => {
    setState((prev) => ({
      ...prev,
      content: prev.content.map((c) => (c.id === id ? { ...c, status } : c)),
    }));
    if (idToken && isOnline) {
      await fetch(`/api/lifeos/content/${id}`, {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify({ status }),
      }).catch(() => {});
    }
  };

  const handleCreateNote = async (note: {
    title: string;
    body: string;
    category: string;
    pinned?: boolean;
  }) => {
    const tempId = Date.now();
    setState((prev) => ({
      ...prev,
      notes: [{ ...note, id: tempId, pinned: Boolean(note.pinned) }, ...prev.notes],
    }));
    if (idToken && isOnline) {
      const res = await fetch('/api/lifeos/notes', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(note),
      }).catch(() => null);
      if (res?.ok) {
        const created = await res.json();
        setState((prev) => ({
          ...prev,
          notes: prev.notes.map((n) => (n.id === tempId ? created : n)),
        }));
      }
    }
  };

  const handleDeleteNote = async (id: number) => {
    setState((prev) => ({
      ...prev,
      notes: prev.notes.filter((n) => n.id !== id),
    }));
    if (idToken && isOnline) {
      await fetch(`/api/lifeos/notes/${id}`, {
        method: 'DELETE',
        headers: authHeaders(),
      }).catch(() => {});
    }
  };

  const handleSaveFinance = async (snapshot: FinanceSnapshot) => {
    setState((prev) => ({ ...prev, finance: snapshot }));
    if (idToken && isOnline) {
      await fetch('/api/lifeos/finance', {
        method: 'PUT',
        headers: authHeaders(),
        body: JSON.stringify(snapshot),
      }).catch(() => {});
    }
  };

  const handleAddCheckpoint = async (input: {
    dateLabel: string;
    focusedMins: number;
    note: string;
  }) => {
    const tasksCompleted = state.tasks.filter((t) => t.completed).length;
    const totalTasks = state.tasks.length;
    const clientsCount = state.clients.length;
    const publishedContent = state.content.filter((c) => c.status === 'published').length;
    const marketingIncomeEgp = state.finance.marketingIncomeEgp;

    const tempId = Date.now();
    const newCheckpoint = {
      id: tempId,
      dateLabel: input.dateLabel,
      tasksCompleted,
      totalTasks,
      clientsCount,
      publishedContent,
      marketingIncomeEgp,
      focusedMins: input.focusedMins,
      note: input.note,
      createdAt: new Date().toISOString(),
    };

    setState((prev) => ({
      ...prev,
      checkpoints: [...prev.checkpoints, newCheckpoint],
    }));

    if (idToken && isOnline) {
      const res = await fetch('/api/lifeos/checkpoints', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(newCheckpoint),
      }).catch(() => null);
      if (res?.ok) {
        const saved = await res.json();
        setState((prev) => ({
          ...prev,
          checkpoints: prev.checkpoints.map((c) => (c.id === tempId ? saved : c)),
        }));
      }
    }
  };

  const handleSaveCoachMessages = async (newMsgs: CoachMessage[]) => {
    if (newMsgs.length === 0) return;
    setState((prev) => ({
      ...prev,
      coachHistory: [...prev.coachHistory, ...newMsgs].slice(-40),
    }));
    if (idToken && isOnline) {
      await fetch('/api/lifeos/coach-history', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ messages: newMsgs }),
      }).catch(() => {});
    }
  };

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-[#0F172A] dark:bg-[#0B0F17] dark:text-[#F1F5F9]">
      <TopBar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        user={user}
        isSigningIn={isSigningIn}
        onSignIn={handleSignIn}
        onSignOut={handleSignOut}
      />

      <main className="mx-auto max-w-[1380px] px-4 py-6 sm:px-6">
        {/* Workspace Utility Toolbar (Theme + PWA Install) */}
        <div className="no-print mb-6 flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-4 dark:border-[#222E42]">
          <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
            <span>{user ? `حسابك السحابي متصل: ${user.email}` : 'الوضع المحلي التلقائي نشط — سجل بجوجل للمزامنة السحابية'}</span>
          </div>

          <div className="flex items-center gap-2">
            {!isInstalled && isInstallable && (
              <button
                type="button"
                onClick={install}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#00D084] px-3 py-1.5 text-xs font-semibold text-[#009960] hover:bg-[#00D084]/10 dark:text-[#00D084]"
              >
                <Download className="h-3.5 w-3.5" />
                تثبيت كتطبيق أوفلاين
              </button>
            )}
            {!isInstalled && !isInstallable && isIOS && (
              <button
                type="button"
                onClick={() => setShowIOSGuide(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold dark:border-[#222E42]"
              >
                تثبيت على iPhone
              </button>
            )}

            <button
              type="button"
              onClick={() => setIsDark((d) => !d)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-[#222E42] dark:bg-[#131A26] dark:text-slate-200"
            >
              {isDark ? <Sun className="h-3.5 w-3.5 text-amber-400" /> : <Moon className="h-3.5 w-3.5" />}
              {isDark ? 'وضع نهاري' : 'وضع ليلي'}
            </button>
          </div>
        </div>

        {activeTab === 'roadmap' && (
          <RoadmapView
            tasks={state.tasks}
            lifeOsState={state}
            onToggleTask={handleToggleTask}
            onAddTask={handleAddTask}
            onAddCheckpoint={handleAddCheckpoint}
          />
        )}

        {activeTab === 'clients' && (
          <ClientsAndQuotesView
            clients={state.clients}
            onSaveClient={handleSaveClient}
            onDeleteClient={handleDeleteClient}
          />
        )}

        {activeTab === 'brand_sfx' && <BrandAndSfxStudioView />}

        {activeTab === 'content_ai' && (
          <ContentAndAiView
            content={state.content}
            lifeOsState={state}
            coachHistory={state.coachHistory}
            onCreateContent={handleCreateContent}
            onUpdateStatus={handleUpdateContentStatus}
            onSaveCoachMessages={handleSaveCoachMessages}
            onSaveTranscriptAsNote={(noteTitle, noteBody) =>
              handleCreateNote({ title: noteTitle, body: noteBody, category: 'voice_memo' })
            }
          />
        )}

        {activeTab === 'finance_workspace' && (
          <FinanceNotesWorkspaceView
            finance={state.finance}
            notes={state.notes}
            workspaceToken={workspaceToken}
            onConnectWorkspace={handleSignIn}
            onSaveFinance={handleSaveFinance}
            onCreateNote={handleCreateNote}
            onDeleteNote={handleDeleteNote}
          />
        )}
      </main>

      {!isOnline && (
        <div className="no-print fixed bottom-4 left-4 z-50 flex items-center gap-2 rounded-lg bg-amber-500 px-3.5 py-2 text-xs font-bold text-[#0B0F17] shadow-lg">
          <WifiOff className="h-4 w-4" />
          وضع الأوفلاين — بياناتك ومختبر الخطوط والـ SFX شغالة محلياً.
        </div>
      )}

      {showIOSGuide && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-sm rounded-xl border border-slate-200 bg-white p-6 dark:border-[#222E42] dark:bg-[#131A26]">
            <h3 className="text-base font-bold">تثبيت التطبيق على iPhone / iPad</h3>
            <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">
              1. اضغط على زر المشاركة (Share) في Safari.
              <br />
              2. اختر &quot;Add to Home Screen&quot;.
            </p>
            <button
              type="button"
              onClick={() => setShowIOSGuide(false)}
              className="mt-4 w-full rounded-lg bg-[#00D084] py-2 text-xs font-bold text-[#0B0F17]"
            >
              فهمت
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
