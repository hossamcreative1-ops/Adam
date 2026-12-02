import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import dotenv from 'dotenv';
import multer from 'multer';
import {
  createPartFromUri,
  GoogleGenAI,
  Modality,
  ThinkingLevel,
  Type,
  type LiveServerMessage,
  type Part,
} from '@google/genai';
import { WebSocketServer } from 'ws';
import { createServer as createViteServer } from 'vite';
import { requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import {
  appendCoachMessages,
  createCheckpointRecord,
  createContentItem,
  createQuickNote,
  createRoadmapTask,
  deleteClient,
  deleteQuickNote,
  getDashboardData,
  saveFinanceSnapshot,
  toggleRoadmapTask,
  updateContentStatus,
  upsertClient,
} from './src/db/lifeOsRepo.ts';

dotenv.config();

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

const aiBeta = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

const COACH_SYSTEM_INSTRUCTIONS: Record<string, string> = {
  beginner_editor:
    'أنت مدرب مونتاج عملي لحسام عبد الجواد. حسام بيشتغل كاشير بالليل (5م–4ف) وعنده شغل توزيع غاز على جنب بشكل مؤقت لتأمين دخله لحين ما يتعلم المونتاج والتصميم والتسويق ويجيب عملاء. اتكلم بالعامية المصرية الواضحة، بدون نظريات طويلة، خطوات قصيرة مرقمة، وركز على CapCut وPremiere Pro والكابشن العربي RTL وربط كل نصيحة بسجل تقدمه الحالي.',
  meta_ads:
    'أنت مستشار إعلانات Meta Ads عملي لحسام عبد الجواد. عنده خلفية أساسية (BM, Pixel, Catalog, CBO/ABO من تجربة WepShop) وبيبني دخل تسويق تدريجي عشان يسيب الشغل المؤقت. ساعده يحلل الأرقام بقاعدة Metric → Diagnosis → Hypothesis → Action وراعي سجل تقدمه الفعلي.',
  sales_offer:
    'أنت مستشار مبيعات وعروض أسعار للمستقلين في مصر. ساعد حسام يصيغ رسائل Outreach قصيرة ومقنعة بالعامية المصرية المحترمة، وعروض أسعار بسيطة بباقة واحدة واضحة بدون مبالغة، مع مراعاة تقدمه أو تراجعه عن آخر محطة مسجلة.',
};

async function withRetry<T>(fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err: unknown) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient =
        msg.includes('503') ||
        msg.includes('429') ||
        msg.includes('UNAVAILABLE') ||
        msg.includes('RESOURCE_EXHAUSTED') ||
        msg.includes('overloaded');
      if (!isTransient || attempt === maxAttempts) {
        throw err;
      }
      const delayMs = 800 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 350);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

interface LifeOsContextInput {
  pace?: string;
  tasksCompleted?: number;
  totalTasks?: number;
  pendingTasks?: Array<{ title: string; weekNumber?: number; track?: string }>;
  completedTasks?: Array<{ title: string }>;
  clients?: Array<{ name: string; stage: string; priceEgp?: number }>;
  publishedContent?: number;
  totalContent?: number;
  finance?: {
    marketingIncomeEgp?: number;
    cashierSalaryEgp?: number;
    gasBizNetEgp?: number;
    monthlyExpensesEgp?: number;
    activeRetainers?: number;
  };
  checkpoints?: Array<{
    dateLabel: string;
    tasksCompleted: number;
    totalTasks: number;
    clientsCount: number;
    publishedContent: number;
    marketingIncomeEgp: number;
    focusedMins: number;
    note?: string;
  }>;
}

function buildLifeOsContextSummary(ctx?: LifeOsContextInput | null): string {
  if (!ctx || typeof ctx !== 'object') return '';
  const tasksDone = Number(ctx.tasksCompleted) || 0;
  const tasksTotal = Number(ctx.totalTasks) || 0;
  const pct = tasksTotal > 0 ? Math.round((tasksDone / tasksTotal) * 100) : 0;
  const checkpoints = Array.isArray(ctx.checkpoints) ? ctx.checkpoints.slice(-6) : [];
  const lastCp = checkpoints.length > 0 ? checkpoints[checkpoints.length - 1] : null;
  const prevCp = checkpoints.length > 1 ? checkpoints[checkpoints.length - 2] : null;

  const currentClients = Array.isArray(ctx.clients) ? ctx.clients.length : 0;
  const currentPublished = Number(ctx.publishedContent) || 0;
  const currentMktIncome = Number(ctx.finance?.marketingIncomeEgp) || 0;

  let deltaSummary = 'لا توجد محطة سابقة مسجلة بعد — يتم المقارنة مع نقطة البداية الحالية.';
  if (lastCp) {
    const dTasks = tasksDone - (Number(lastCp.tasksCompleted) || 0);
    const dClients = currentClients - (Number(lastCp.clientsCount) || 0);
    const dPub = currentPublished - (Number(lastCp.publishedContent) || 0);
    const dIncome = currentMktIncome - (Number(lastCp.marketingIncomeEgp) || 0);
    deltaSummary = `الفرق منذ آخر محطة (${lastCp.dateLabel}): المهام المكتملة (${dTasks >= 0 ? `+${dTasks}` : dTasks})، العملاء (${dClients >= 0 ? `+${dClients}` : dClients})، المنشورات المنشورة (${dPub >= 0 ? `+${dPub}` : dPub})، دخل التسويق (${dIncome >= 0 ? `+${dIncome}` : dIncome} ج).`;
    if (prevCp) {
      const prevStepTasks = (Number(lastCp.tasksCompleted) || 0) - (Number(prevCp.tasksCompleted) || 0);
      deltaSummary += ` وقبلها بين (${prevCp.dateLabel}) و(${lastCp.dateLabel}) كان التغير في المهام: ${prevStepTasks >= 0 ? `+${prevStepTasks}` : prevStepTasks}.`;
    }
  }

  const pendingList = (ctx.pendingTasks ?? [])
    .slice(0, 6)
    .map((t) => `- [أسبوع ${t.weekNumber ?? 1} · ${t.track ?? ''}] ${t.title}`)
    .join('\n');

  const cpLines = checkpoints
    .map(
      (c) =>
        `• ${c.dateLabel}: مهام ${c.tasksCompleted}/${c.totalTasks} | عملاء ${c.clientsCount} | منشور ${c.publishedContent} | دخل تسويق ${c.marketingIncomeEgp} ج | تركيز ${c.focusedMins} د${c.note ? ` | ملاحظة: ${c.note}` : ''}`
    )
    .join('\n');

  return [
    '=== سياق حسام الحي وسجل تقدمه ===',
    `الوضع الحالي: يعمل كاشير ليلي (5م–4ف) + توزيع غاز مؤقت لتغطية المصاريف لحين الانتقال للتسويق/المونتاج/التصميم.`,
    `الطاقة المتاحة اليوم: ${ctx.pace === 'compact' ? 'وقت ضيق (1–2 ساعة)' : 'وقت ممتد (3–4 ساعات)'}.`,
    `الإنجاز الكلي الآن: ${tasksDone}/${tasksTotal} مهمة (${pct}%) | عملاء في القائمة: ${currentClients} | محتوى منشور: ${currentPublished}/${Number(ctx.totalContent) || 0} | دخل التسويق: ${currentMktIncome} ج من مصاريف ${Number(ctx.finance?.monthlyExpensesEgp) || 7000} ج.`,
    deltaSummary,
    pendingList ? `أبرز المهام القادمة غير المكتملة:\n${pendingList}` : 'كل المهام الحالية مكتملة.',
    cpLines ? `السجل التاريخي لمحطات التقدم:\n${cpLines}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

const MAX_CREATIVE_FILE_BYTES = 200 * 1024 * 1024; // 200 MB per asset
const creativeUploadDir = path.join(os.tmpdir(), 'hossam_creative_uploads');
fs.mkdirSync(creativeUploadDir, { recursive: true });

const creativeUpload = multer({
  dest: creativeUploadDir,
  limits: {
    fileSize: MAX_CREATIVE_FILE_BYTES,
    files: 2,
  },
});

function parseCreativeFiles(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  creativeUpload.fields([
    { name: 'fileA', maxCount: 1 },
    { name: 'fileB', maxCount: 1 },
  ])(req, res, (err: unknown) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          error: 'حجم الملف يتجاوز الحد الأقصى (200 ميجا لكل ملف). ضغط بسيط أو تقسيم الملف هيحل المشكلة.',
        });
      }
      const msg = err instanceof Error ? err.message : 'فشل استقبال الملفات.';
      return res.status(400).json({ error: msg });
    }
    next();
  });
}

async function prepareUploadedCreativePart(
  file: Express.Multer.File,
  uploadedGeminiNames: string[]
): Promise<Part> {
  const cleanMime = String(file.mimetype || 'application/octet-stream')
    .split(';')[0]
    .trim();

  if (
    cleanMime === 'application/octet-stream' ||
    /\.(psd|psb|ai|prproj|aep)$/i.test(file.originalname || '')
  ) {
    throw new Error(
      `الملف "${file.originalname}" بصيغة مشروع خام غير مدعومة للرؤية المباشرة. صدّره كـ PNG / JPG / PDF أو MP4 / MOV وارفعه تاني.`
    );
  }

  // Fast inline path for light images/audio under 8 MB; Gemini Files API for videos and heavy assets up to 200 MB
  if (file.size <= 8 * 1024 * 1024 && !cleanMime.startsWith('video/')) {
    const buf = await fs.promises.readFile(file.path);
    return {
      inlineData: {
        mimeType: cleanMime,
        data: buf.toString('base64'),
      },
    };
  }

  const uploaded = await aiBeta.files.upload({
    file: file.path,
    config: {
      mimeType: cleanMime,
      displayName: file.originalname || 'creative_asset',
    },
  });

  if (!uploaded.name || !uploaded.uri) {
    throw new Error(`تعذر رفع "${file.originalname}" إلى Gemini Files API.`);
  }
  uploadedGeminiNames.push(uploaded.name);

  let current = uploaded;
  const maxWaitMs = 120_000;
  const startedAt = Date.now();
  while (current.state === 'PROCESSING') {
    if (Date.now() - startedAt > maxWaitMs) {
      throw new Error(`استغرق تجهيز الفيديو "${file.originalname}" وقتاً طويلاً. جرب فيديو أقصر أو مضغوط H.264.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
    current = await aiBeta.files.get({ name: uploaded.name });
  }

  if (current.state === 'FAILED') {
    throw new Error(`تعذر فك تشفير الملف "${file.originalname}" داخل محرك الفيديو.`);
  }

  return createPartFromUri(current.uri || uploaded.uri, current.mimeType || cleanMime);
}

async function startServer() {
  const app = express();
  const server = http.createServer(app);
  server.requestTimeout = 10 * 60 * 1000;

  app.use(express.json({ limit: '30mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // Cloud SQL Life OS Protected Routes
  app.get('/api/lifeos/bootstrap', requireAuth, async (req: AuthRequest, res) => {
    try {
      const data = await getDashboardData(req.dbUserId!);
      res.json(data);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Failed to load workspace';
      res.status(500).json({ error: msg });
    }
  });

  app.patch('/api/lifeos/tasks/:id', requireAuth, async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || typeof req.body?.completed !== 'boolean') {
        return res.status(400).json({ error: 'Invalid task payload' });
      }
      const updated = await toggleRoadmapTask(req.dbUserId!, id, req.body.completed);
      if (!updated) return res.status(404).json({ error: 'Task not found' });
      res.json(updated);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Failed to update task';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/lifeos/tasks', requireAuth, async (req: AuthRequest, res) => {
    try {
      const { weekNumber, dayRange, title, deliverable, track, estimatedMins, notes } = req.body ?? {};
      if (!title || !deliverable || typeof weekNumber !== 'number') {
        return res.status(400).json({ error: 'Missing required task fields' });
      }
      const created = await createRoadmapTask(req.dbUserId!, {
        weekNumber,
        dayRange: String(dayRange || 'مهمة إضافية'),
        title: String(title).slice(0, 200),
        deliverable: String(deliverable).slice(0, 300),
        track: String(track || 'outreach'),
        estimatedMins: Number(estimatedMins) || 60,
        notes: notes ? String(notes).slice(0, 500) : '',
      });
      res.json(created);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Failed to create task';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/lifeos/clients', requireAuth, async (req: AuthRequest, res) => {
    try {
      const body = req.body ?? {};
      if (!body.name || !body.businessType) {
        return res.status(400).json({ error: 'Client name and business type are required' });
      }
      const saved = await upsertClient(req.dbUserId!, {
        id: body.id ? Number(body.id) : undefined,
        name: String(body.name).slice(0, 150),
        businessType: String(body.businessType).slice(0, 150),
        phone: body.phone ? String(body.phone).slice(0, 40) : '',
        stage: String(body.stage || 'lead'),
        packageName: body.packageName ? String(body.packageName).slice(0, 180) : '',
        priceEgp: Math.max(0, Number(body.priceEgp) || 0),
        depositPaidEgp: Math.max(0, Number(body.depositPaidEgp) || 0),
        deliverables: body.deliverables ? String(body.deliverables).slice(0, 600) : '',
        nextAction: body.nextAction ? String(body.nextAction).slice(0, 300) : '',
      });
      res.json(saved);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Failed to save client';
      res.status(500).json({ error: msg });
    }
  });

  app.delete('/api/lifeos/clients/:id', requireAuth, async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid client id' });
      await deleteClient(req.dbUserId!, id);
      res.json({ deleted: true });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Failed to delete client';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/lifeos/content', requireAuth, async (req: AuthRequest, res) => {
    try {
      const body = req.body ?? {};
      if (!body.title) return res.status(400).json({ error: 'Title is required' });
      const created = await createContentItem(req.dbUserId!, {
        title: String(body.title).slice(0, 220),
        pillar: String(body.pillar || 'learn_in_public'),
        format: String(body.format || 'reel'),
        platform: String(body.platform || 'Instagram · YouTube Shorts'),
        status: String(body.status || 'idea'),
        hookText: body.hookText ? String(body.hookText).slice(0, 300) : '',
        scheduledDay: body.scheduledDay ? String(body.scheduledDay).slice(0, 40) : 'الأحد',
      });
      res.json(created);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Failed to create content item';
      res.status(500).json({ error: msg });
    }
  });

  app.patch('/api/lifeos/content/:id', requireAuth, async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || !req.body?.status) {
        return res.status(400).json({ error: 'Invalid content update' });
      }
      const updated = await updateContentStatus(req.dbUserId!, id, String(req.body.status));
      if (!updated) return res.status(404).json({ error: 'Content item not found' });
      res.json(updated);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Failed to update content';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/lifeos/notes', requireAuth, async (req: AuthRequest, res) => {
    try {
      const body = req.body ?? {};
      if (!body.title || !body.body) {
        return res.status(400).json({ error: 'Title and body are required' });
      }
      const created = await createQuickNote(req.dbUserId!, {
        title: String(body.title).slice(0, 180),
        body: String(body.body).slice(0, 2000),
        category: String(body.category || 'idea'),
        pinned: Boolean(body.pinned),
      });
      res.json(created);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Failed to save note';
      res.status(500).json({ error: msg });
    }
  });

  app.delete('/api/lifeos/notes/:id', requireAuth, async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid note id' });
      await deleteQuickNote(req.dbUserId!, id);
      res.json({ deleted: true });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Failed to delete note';
      res.status(500).json({ error: msg });
    }
  });

  app.put('/api/lifeos/finance', requireAuth, async (req: AuthRequest, res) => {
    try {
      const body = req.body ?? {};
      const saved = await saveFinanceSnapshot(req.dbUserId!, {
        monthLabel: String(body.monthLabel || 'الشهر الحالي').slice(0, 60),
        cashierSalaryEgp: Math.max(0, Number(body.cashierSalaryEgp) || 0),
        marketingIncomeEgp: Math.max(0, Number(body.marketingIncomeEgp) || 0),
        gasBizNetEgp: Math.max(0, Number(body.gasBizNetEgp) || 0),
        monthlyExpensesEgp: Math.max(0, Number(body.monthlyExpensesEgp) || 0),
        emergencySavingsEgp: Math.max(0, Number(body.emergencySavingsEgp) || 0),
        activeRetainers: Math.max(0, Number(body.activeRetainers) || 0),
        consecutiveMonthsCovered: Math.max(0, Number(body.consecutiveMonthsCovered) || 0),
      });
      res.json(saved);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Failed to save finance snapshot';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/lifeos/checkpoints', requireAuth, async (req: AuthRequest, res) => {
    try {
      const body = req.body ?? {};
      const created = await createCheckpointRecord(req.dbUserId!, {
        dateLabel: String(body.dateLabel || new Date().toLocaleDateString('ar-EG')).slice(0, 80),
        tasksCompleted: Math.max(0, Number(body.tasksCompleted) || 0),
        totalTasks: Math.max(0, Number(body.totalTasks) || 0),
        clientsCount: Math.max(0, Number(body.clientsCount) || 0),
        publishedContent: Math.max(0, Number(body.publishedContent) || 0),
        marketingIncomeEgp: Math.max(0, Number(body.marketingIncomeEgp) || 0),
        focusedMins: Math.max(0, Number(body.focusedMins) || 0),
        note: body.note ? String(body.note).slice(0, 600) : '',
      });
      res.json(created);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Failed to save progress checkpoint';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/lifeos/coach-history', requireAuth, async (req: AuthRequest, res) => {
    try {
      const msgs = Array.isArray(req.body?.messages) ? req.body.messages.slice(0, 10) : [];
      if (msgs.length === 0) {
        return res.status(400).json({ error: 'Messages array is required' });
      }
      const clean = msgs.map((m: { role?: string; text?: string }) => ({
        role: m.role === 'user' ? ('user' as const) : ('model' as const),
        text: String(m.text || '').slice(0, 4000),
      }));
      const saved = await appendCoachMessages(req.dbUserId!, clean);
      res.json(saved);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Failed to save coach history';
      res.status(500).json({ error: msg });
    }
  });

  // Free-Tier Gemini AI Endpoints (Server-Side)
  app.post('/api/ai/chat', async (req, res) => {
    try {
      const { messages, role = 'beginner_editor', fastMode = false, lifeOsContext } = req.body ?? {};
      if (!Array.isArray(messages) || messages.length === 0) {
        return res.status(400).json({ error: 'Messages array is required' });
      }
      if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({ error: 'GEMINI_API_KEY is not configured in Secrets.' });
      }

      const model = fastMode ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';
      const baseInstruction =
        COACH_SYSTEM_INSTRUCTIONS[role] ?? COACH_SYSTEM_INSTRUCTIONS.beginner_editor;
      const contextSummary = buildLifeOsContextSummary(lifeOsContext);
      const systemInstruction = contextSummary
        ? `${baseInstruction}\n\n${contextSummary}\n\nاستخدم هذه البيانات لقياس تقدم أو تراجع حسام الفعلي وإعطاء نصيحة أو جدول مبني على ما حدث سابقاً.`
        : baseInstruction;

      const formattedHistory = messages.slice(0, -1).map((m: { role: string; text: string }) => ({
        role: m.role === 'model' ? 'model' : 'user',
        parts: [{ text: String(m.text ?? '') }],
      }));
      const latestMsg = String(messages[messages.length - 1]?.text ?? '');

      const chat = ai.chats.create({
        model,
        history: formattedHistory,
        config: {
          systemInstruction,
        },
      });

      const response = await withRetry(() => chat.sendMessage({ message: latestMsg }));
      res.json({ reply: response.text ?? '', model });
    } catch (error: unknown) {
      console.error('Gemini chat error:', error);
      const message = error instanceof Error ? error.message : 'AI request failed';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/ai/coach-plan', async (req, res) => {
    try {
      const { lifeOsContext, focusGoal = '' } = req.body ?? {};
      if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({ error: 'GEMINI_API_KEY is not configured in Secrets.' });
      }

      const contextSummary = buildLifeOsContextSummary(lifeOsContext);
      const promptText = [
        contextSummary || 'لا توجد بيانات سابقة بعد — افترض نقطة بداية لشخص يعمل كاشير 5م–4ف ويدير توزيع غاز مؤقتاً.',
        focusGoal ? `تركيز حسام المطلوب اليوم: ${String(focusGoal).slice(0, 300)}` : '',
        'قيّم المسار بموضوعية مقارنة بالمحطات السابقة (تقدم أم ثبات أم تراجع)، وادّي نصيحة صريحة وعملية، ونظّم جدول اليوم حسب الوقت المتاح، واقترح من 1 إلى 3 مهام محددة قابلة للإضافة فوراً للخطة.',
      ]
        .filter(Boolean)
        .join('\n\n');

      const response = await withRetry(() =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: promptText,
          config: {
            thinkingConfig: {
              thinkingLevel: ThinkingLevel.HIGH,
            },
            systemInstruction:
              'أنت المخطط الاستراتيجي الشخصي لحسام عبد الجواد. حسام يعمل شفت كاشير ليلي (5 مساءً – 4 فجراً) وعنده شغل توزيع غاز مؤقت كمصدر دخل لحين ما يتقن التصوير والمونتاج والتصميم والتسويق. مهمتك قراءة تاريخ محطاته ومهامه وعملائه بدقة، وتحديد هل هو في حالة تقدم (progressing) أم ثبات/تباطؤ (stagnant) أم تراجع (regressing)، ثم تقديم نصيحة واقعية بالعامية المصرية بدون جلد ذات ولا تنظير، وجدول يومي عملي يحترم نومه ووقته الذهبي قبل الشفت، مع 1–3 مهام تنفيذية دقيقة جاهزة للإضافة.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              required: [
                'trendStatus',
                'trendHeadline',
                'progressAnalysis',
                'advice',
                'todaySchedule',
                'suggestedTasks',
              ],
              properties: {
                trendStatus: {
                  type: Type.STRING,
                  description: "Must be exactly one of: 'progressing', 'stagnant', 'regressing'",
                },
                trendHeadline: { type: Type.STRING },
                progressAnalysis: { type: Type.STRING },
                advice: { type: Type.STRING },
                todaySchedule: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    required: ['timeBlock', 'focus', 'durationMins', 'exactAction'],
                    properties: {
                      timeBlock: { type: Type.STRING },
                      focus: { type: Type.STRING },
                      durationMins: { type: Type.INTEGER },
                      exactAction: { type: Type.STRING },
                    },
                  },
                },
                suggestedTasks: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    required: [
                      'weekNumber',
                      'dayRange',
                      'title',
                      'deliverable',
                      'track',
                      'estimatedMins',
                      'reason',
                    ],
                    properties: {
                      weekNumber: { type: Type.INTEGER },
                      dayRange: { type: Type.STRING },
                      title: { type: Type.STRING },
                      deliverable: { type: Type.STRING },
                      track: {
                        type: Type.STRING,
                        description: "One of: 'premiere', 'design', 'meta', 'outreach', 'brand'",
                      },
                      estimatedMins: { type: Type.INTEGER },
                      reason: { type: Type.STRING },
                    },
                  },
                },
              },
            },
          },
        })
      );

      const plan = JSON.parse((response.text ?? '{}').trim());
      res.json({ plan, model: 'gemini-4-hydrogen' });
    } catch (error: unknown) {
      console.error('Gemini coach plan error:', error);
      const message = error instanceof Error ? error.message : 'تعذر تحليل التقدم وبناء الخطة.';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/ai/quick', async (req, res) => {
    try {
      const { prompt, context } = req.body ?? {};
      if (!prompt || typeof prompt !== 'string') {
        return res.status(400).json({ error: 'Prompt is required' });
      }
      if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({ error: 'GEMINI_API_KEY is not configured in Secrets.' });
      }

      const response = await withRetry(() =>
        ai.models.generateContent({
          model: 'gemini-3.1-flash-lite',
          contents: context ? `${context}\n\nالطلب: ${prompt}` : prompt,
          config: {
            systemInstruction:
              'اكتب رداً عملياً قصيراً ومباشراً بالعامية المصرية النظيفة يناسب حسام عبد الجواد (مبتدئ يبحث عن أول عميل في التسويق والمونتاج). لا تطيل.',
          },
        })
      );

      res.json({ text: response.text ?? '' });
    } catch (error: unknown) {
      console.error('Gemini quick error:', error);
      const message = error instanceof Error ? error.message : 'Quick AI failed';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/ai/analyze-creative', parseCreativeFiles, async (req, res) => {
    const filesMap = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
    const fileA = filesMap.fileA?.[0];
    const fileB = filesMap.fileB?.[0];
    const uploadedGeminiNames: string[] = [];

    try {
      if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({ error: 'GEMINI_API_KEY is not configured in Secrets.' });
      }

      const body = req.body ?? {};
      const mode = String(body.mode || 'evaluate');
      const goal = String(body.goal || 'إعلان مبيعات (Meta Ads)');
      const notebookContext = String(body.notebookContext || '');
      const deepThink = body.deepThink === true || body.deepThink === 'true';

      const textA = String(body.textA ?? body.itemA?.text ?? '').trim();
      const textB = String(body.textB ?? body.itemB?.text ?? '').trim();
      const jsonItemA = body.itemA as { base64?: string; mimeType?: string } | undefined;
      const jsonItemB = body.itemB as { base64?: string; mimeType?: string } | undefined;

      const hasItemA = Boolean(textA || fileA || jsonItemA?.base64);
      const hasItemB = Boolean(textB || fileB || jsonItemB?.base64);
      if (!hasItemA) {
        return res.status(400).json({ error: 'يرجى رفع صورة أو فيديو أو كتابة سكريبت للعنصر (أ) على الأقل.' });
      }
      if (mode === 'compare' && !hasItemB) {
        return res.status(400).json({ error: 'في وضع المقارنة، يرجى إدخال العنصر (ب) أيضاً.' });
      }

      const parts: Part[] = [];
      parts.push({
        text: `نوع المهمة: ${mode === 'compare' ? 'مقارنة شاملة وتقييم بين العنصر أ والعنصر ب لاختيار الأفضل' : 'تحليل وتقييم عميق للعنصر أ'}.\nالهدف التسويقي: ${goal.slice(0, 120)}`,
      });

      if (notebookContext.trim()) {
        parts.push({
          text: `مرجع وبريف المشروع (من NotebookLM / الملاحظات):\n${notebookContext.trim().slice(0, 6000)}`,
        });
      }

      parts.push({ text: '--- بداية العنصر (أ / A) ---' });
      if (textA) {
        parts.push({ text: `النص أو السكريبت (أ):\n${textA.slice(0, 8000)}` });
      }
      if (fileA) {
        parts.push(await prepareUploadedCreativePart(fileA, uploadedGeminiNames));
      } else if (jsonItemA?.base64 && jsonItemA?.mimeType) {
        const cleanMimeA = String(jsonItemA.mimeType).split(';')[0].trim();
        parts.push({ inlineData: { mimeType: cleanMimeA, data: String(jsonItemA.base64) } });
      }

      if (mode === 'compare' && hasItemB) {
        parts.push({ text: '--- بداية العنصر (ب / B) ---' });
        if (textB) {
          parts.push({ text: `النص أو السكريبت (ب):\n${textB.slice(0, 8000)}` });
        }
        if (fileB) {
          parts.push(await prepareUploadedCreativePart(fileB, uploadedGeminiNames));
        } else if (jsonItemB?.base64 && jsonItemB?.mimeType) {
          const cleanMimeB = String(jsonItemB.mimeType).split(';')[0].trim();
          parts.push({ inlineData: { mimeType: cleanMimeB, data: String(jsonItemB.base64) } });
        }
      }

      // Use aiBeta when Gemini Files API URIs are attached (files live on v1beta), otherwise ai
      const clientForAnalysis = uploadedGeminiNames.length > 0 ? aiBeta : ai;
      const analysisSchema = {
        type: Type.OBJECT,
        required: [
          'winner',
          'itemAScore',
          'itemBScore',
          'comparisonVerdict',
          'scores',
          'strengths',
          'weaknesses',
          'actionableFixes',
          'improvedVersion',
        ],
        properties: {
          winner: {
            type: Type.STRING,
            description: "In compare mode: 'A', 'B', or 'TIE'. In evaluate mode: 'N/A'.",
          },
          itemAScore: { type: Type.INTEGER },
          itemBScore: { type: Type.INTEGER },
          comparisonVerdict: { type: Type.STRING },
          scores: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              required: ['criterion', 'scoreA', 'scoreB', 'note'],
              properties: {
                criterion: { type: Type.STRING },
                scoreA: { type: Type.INTEGER },
                scoreB: { type: Type.INTEGER },
                note: { type: Type.STRING },
              },
            },
          },
          strengths: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          weaknesses: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          actionableFixes: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          improvedVersion: { type: Type.STRING },
        },
      };
      const analysisInstruction =
        'أنت ناقد ومدير إبداعي ومحلل أداء تسويقي (Performance Creative Strategist) خبير في السوق المصري. مهمتك المقارنة الدقيقة، والتحليل العميق، والتقييم الصارم والموضوعي للصور، الفيديوهات (Reels/Shorts)، ملفات الـ PDF/البريفات، والسكريبتات. التزم بالعامية المصرية الواضحة والعملية، وحدد بدقة: قوة أول 3 ثواني (Hook)، وضوح القيمة للمشتري المصري، جودة التصميم/الإيقاع البصري، مطابقة المرجع المرفق إن وجد، وقوة الـ CTA. أعطِ درجات واقعية من 0 إلى 100 بدون مجاملة، وحدد 5 معايير في جدول التقييم، واكتب نقاط القوة والضعف وخطوات تعديل فورية قابلة للتنفيذ.';

      let usedModel = 'gemini-4-hydrogen';
      let response;
      try {
        response = await withRetry(() =>
          clientForAnalysis.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: { parts },
            config: {
              thinkingConfig: {
                thinkingLevel: deepThink ? ThinkingLevel.XHIGH : ThinkingLevel.HIGH,
              },
              systemInstruction: analysisInstruction,
              responseMimeType: 'application/json',
              responseSchema: analysisSchema,
            },
          })
        );
      } catch (primaryErr: unknown) {
        const msg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
        const isOverloaded = msg.includes('503') || msg.includes('UNAVAILABLE');
        if (!isOverloaded) throw primaryErr;
        usedModel = 'gemini-3.1-flash-lite';
        response = await withRetry(() =>
          clientForAnalysis.models.generateContent({
            model: 'gemini-3.1-flash-lite',
            contents: { parts },
            config: {
              thinkingConfig: {
                thinkingLevel: ThinkingLevel.HIGH,
              },
              systemInstruction: analysisInstruction,
              responseMimeType: 'application/json',
              responseSchema: analysisSchema,
            },
          })
        );
      }

      const parsed = JSON.parse((response.text ?? '{}').trim());
      res.json({
        analysis: parsed,
        model: usedModel,
        thinkingLevel: usedModel === 'gemini-4-hydrogen' && deepThink ? 'XHIGH' : 'HIGH',
      });
    } catch (error: unknown) {
      console.error('Gemini creative analysis error:', error);
      const rawMsg = error instanceof Error ? error.message : 'تعذر تحليل المحتوى.';
      const friendly =
        rawMsg.includes('503') || rawMsg.includes('UNAVAILABLE')
          ? 'خادم التحليل عليه ضغط مؤقت الآن. حاول مجدداً بعد ثوانٍ.'
          : rawMsg;
      res.status(500).json({ error: friendly });
    } finally {
      for (const f of [fileA, fileB]) {
        if (f?.path) {
          fs.promises.unlink(f.path).catch(() => {});
        }
      }
      for (const name of uploadedGeminiNames) {
        aiBeta.files.delete({ name }).catch(() => {});
      }
    }
  });

  app.post('/api/ai/transcribe', async (req, res) => {
    try {
      const { audioBase64, mimeType = 'audio/webm' } = req.body ?? {};
      if (!audioBase64 || typeof audioBase64 !== 'string') {
        return res.status(400).json({ error: 'Audio data is required' });
      }
      if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({ error: 'GEMINI_API_KEY is not configured in Secrets.' });
      }

      const cleanMimeType = String(mimeType).split(';')[0].trim() || 'audio/webm';
      const response = await aiBeta.models.generateContent({
        model: 'gemini-3.5-transcribe',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: cleanMimeType,
                data: audioBase64,
              },
            },
            {
              text: 'فرّغ هذا التسجيل الصوتي بدقة باللغة العربية (أو الإنجليزية إن وجدت) مع علامات ترقيم واضحة بدون إضافات.',
            },
          ],
        },
      });

      res.json({ transcript: response.text ?? '' });
    } catch (error: unknown) {
      console.error('Gemini transcribe error:', error);
      const message = error instanceof Error ? error.message : 'Audio transcription failed';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/ai/tts', async (req, res) => {
    try {
      const { text, style = 'Natural warm Egyptian narrator', voiceName = 'Kore' } = req.body ?? {};
      if (!text || typeof text !== 'string') {
        return res.status(400).json({ error: 'Text is required for TTS' });
      }
      if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({ error: 'GEMINI_API_KEY is not configured in Secrets.' });
      }

      const response = await aiBeta.models.generateContent({
        model: 'gemini-3.8-flash-lite-tts',
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: text.slice(0, 1200),
                speechMetadata: {
                  style: String(style),
                },
              },
            ],
          },
        ],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: String(voiceName),
              },
            },
          },
        },
      });

      const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (!base64Audio) {
        return res.status(502).json({ error: 'No audio returned from speech model.' });
      }
      res.json({ audioBase64: base64Audio, mimeType: 'audio/wav' });
    } catch (error: unknown) {
      console.error('Gemini TTS error:', error);
      const message = error instanceof Error ? error.message : 'TTS generation failed';
      res.status(500).json({ error: message });
    }
  });

  // Real-time Gemini Live API Voice Coach over WebSocket (/live)
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    try {
      const reqUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
      if (reqUrl.pathname === '/live') {
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit('connection', ws, request);
        });
      }
    } catch {
      // Ignore malformed upgrade URLs
    }
  });
  wss.on('connection', async (clientWs) => {
    let liveSession: Awaited<ReturnType<typeof ai.live.connect>> | null = null;
    try {
      if (!process.env.GEMINI_API_KEY) {
        clientWs.send(JSON.stringify({ error: 'GEMINI_API_KEY is missing' }));
        clientWs.close();
        return;
      }

      liveSession = await aiBeta.live.connect({
        model: 'gemini-3.8-live',
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Zephyr' } },
          },
          systemInstruction:
            'أنت المساعد الصوتي الشخصي لحسام عبد الجواد (Hossam Creative). تكلم بالعامية المصرية باختصار ووضوح، وساعده في ترتيب يومه، أفكار Reels، وتجهيز عروض العملاء.',
        },
        callbacks: {
          onmessage: (message: LiveServerMessage) => {
            if (clientWs.readyState !== 1) return;
            const content = message.serverContent;
            if (content?.inputTranscription?.text) {
              clientWs.send(JSON.stringify({ inputTranscript: content.inputTranscription.text }));
            }
            if (content?.outputTranscription?.text) {
              clientWs.send(JSON.stringify({ outputTranscript: content.outputTranscription.text }));
            }
            for (const part of content?.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                clientWs.send(JSON.stringify({ audio: part.inlineData.data }));
              }
            }
            if (content?.interrupted) {
              clientWs.send(JSON.stringify({ interrupted: true }));
            }
          },
          onerror: (err) => {
            console.error('Gemini Live error:', err);
            if (clientWs.readyState === 1) {
              clientWs.send(JSON.stringify({ error: 'Live voice session encountered an error.' }));
            }
          },
        },
      });

      if (clientWs.readyState === 1) {
        clientWs.send(JSON.stringify({ ready: true }));
      }
    } catch (error: unknown) {
      console.error('Failed to initialize Gemini Live:', error);
      if (clientWs.readyState === 1) {
        clientWs.send(
          JSON.stringify({
            error: error instanceof Error ? error.message : 'Live voice connection failed',
          })
        );
      }
      clientWs.close();
      return;
    }

    clientWs.on('message', (raw) => {
      if (!liveSession) return;
      try {
        const parsed = JSON.parse(raw.toString()) as { audio?: string; text?: string };
        if (parsed.audio) {
          liveSession.sendRealtimeInput({
            audio: { data: parsed.audio, mimeType: 'audio/pcm;rate=16000' },
          });
        } else if (parsed.text) {
          liveSession.sendRealtimeInput({ text: parsed.text });
        }
      } catch {
        // Ignore malformed messages
      }
    });

    clientWs.on('close', () => {
      try {
        liveSession?.close();
      } catch {
        // Ignore close errors
      }
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        ws: { server },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const PORT = Number(process.env.PORT) || 3000;
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Hossam Creative Life OS listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
