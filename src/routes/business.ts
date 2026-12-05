import type { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import type { ZodTypeAny, z } from 'zod';
import { unauthenticatedError } from '../middleware/auth.js';
import { requireRole } from '../middleware/require-role.js';
import { requireVictimAudit } from '../middleware/victim-audit-enforcer.js';
import {
  assignmentBodySchema,
  syncBodySchema,
  victimIdParamSchema,
  victimOverrideBodySchema,
} from '../schemas/business.js';
import type {
  AssignmentStubResponse,
  VictimDetailResponse,
  VictimListResponse,
  VictimOverrideResponse,
} from '../schemas/responses.js';
import { mergeSyncResults, prepareSyncBatch } from '../services/sync-batch.js';
import { victimAudit, type VictimAudit } from '../services/victim-audit.js';
import type { VictimStore } from '../services/victim-store.js';
import { AppError } from '../types/errors.js';
import type { AuthContext } from '../types/express.js';

/**
 * OSP-62: RBAC matrisini taşıyan iş uçları (yollar /api/v1'e görelidir). OSP-97 ile /sync ve
 * /victims gerçek tablolara (victim_records, rescuer_observations, field_notes) bağlandı;
 * /assignments hâlâ STUB'dır.
 *
 * | Uç                             | rescuer | coordinator | administrator |
 * |--------------------------------|---------|-------------|---------------|
 * | POST  /sync                    | evet    | 403         | 403           |
 * | GET   /victims                 | 403     | evet        | evet          |
 * | GET   /victims/:id             | 403     | evet        | evet          |
 * | PATCH /victims/:id/override    | 403     | evet        | 403           |
 * | POST  /assignments             | 403     | evet        | 403           |
 *
 * Sıra her uçta aynıdır: `requireRole` -> doğrulama -> store. Şemaya uymayan (ama geçerli
 * JSON olan) gövde rol kontrolünde 403 alır ve store'a hiç ulaşmaz. JSON sözdizimi hatası ise
 * rol kontrolünden ÖNCE 400 döner: app.ts'te `jsonBody` bu router'dan önce (kimlik
 * doğrulandıktan sonra) çalışır; mount sırası bilinçli olarak böyledir.
 */

const invalidIdError = () =>
  new AppError(400, 'VALIDATION_ERROR', 'The record id must be a valid UUID.');
// Zod ayrıntıları gönderilmez: istemciye sabit, kısa bir mesaj yeterli.
const invalidPayloadError = () =>
  new AppError(400, 'VALIDATION_ERROR', 'The request body failed validation.');
const victimNotFoundError = () =>
  new AppError(404, 'NOT_FOUND', 'The requested victim record does not exist.');

/**
 * Kazazede verisi kişisel veridir: tarayıcı/proxy önbelleğinde saklanmasın diye okuma
 * uçlarının yanıtlarına `Cache-Control: no-store` eklenir.
 */
const noStore: RequestHandler = (_req: Request, res: Response, next: NextFunction) => {
  res.set('Cache-Control', 'no-store');
  next();
};

/** Gövdeyi şemaya göre doğrular; geçersizse 400 VALIDATION_ERROR fırlatır. */
// Dönüş tipi şemanın ÇIKTI tipidir (ör. `.default([])` sonrası alan zorunlu).
function parseBody<S extends ZodTypeAny>(schema: S, body: unknown): z.output<S> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw invalidPayloadError();
  return parsed.data as z.output<S>;
}

/** `:id` parametresini UUID olarak doğrular (geçersiz değer DB'ye hiç gönderilmez). */
function parseVictimId(req: Request): string {
  const parsed = victimIdParamSchema.safeParse(req.params.id);
  if (!parsed.success) throw invalidIdError();
  return parsed.data;
}

/** `requireRole` sonrasında `req.auth` her zaman vardır; tip daraltma + savunma amaçlı kontrol. */
function authOf(req: Request): AuthContext {
  if (!req.auth) throw unauthenticatedError();
  return req.auth;
}

export function registerBusinessRoutes(
  router: Router,
  store: VictimStore,
  audit: VictimAudit = victimAudit,
): void {
  // OSP-65 (AC-28): başarılı her kazazede verisi cevabından önce audit satırı yazılmış olmalı;
  // yazılmamışsa requireVictimAudit 2xx cevabı 500'e çevirir. Yazma uçlarında (/sync,
  // override) audit satırını store, değişiklikle aynı DB transaction'ında yazar.
  // TODO(OSP-65 / atama tablosu): /assignments şu an hiçbir şey kaydetmediği (stub,
  // persisted: false) için audit edilmez. Atama kalıcı kaydedilmeye başladığında bu uç da
  // yazımla aynı transaction'da bir audit satırı yazmalı ve enforcer'a eklenmelidir.
  router.use(['/sync', '/victims'], requireVictimAudit);

  // Express 5: async handler'ın fırlattığı hata otomatik olarak errorHandler'a gider.
  //
  // OSP-97: gövde yapısal olarak geçersizse (yanlış tip, fazla öğe, bilinmeyen alan) tüm istek
  // 400 olur ve hiçbir şey yazılmaz. Yapısal olarak geçerli ama tek tek çözülemeyen öğeler
  // (ör. bozuk paket -> LEN) yalnızca o öğede `rejected` olur; diğerleri işlenir. Cevap 200 ve
  // istekle aynı sırada öğe sonuçlarıdır:
  //   { observations: [{status, reason?}], field_notes: [{status, reason?}] }
  router.post('/sync', requireRole('rescuer'), async (req: Request, res: Response) => {
    const auth = authOf(req);
    const body = parseBody(syncBodySchema, req.body);
    const { input, preResults } = prepareSyncBatch(body, Date.now());
    // Birleştirme + gözlemler + notlar + OBSERVATION_SYNC tek transaction'da; audit yazılamazsa
    // hiçbir şey kaydedilmez. Tüm öğeler reddedilmiş olsa da çağrılır (özet audit satırı).
    const stored = await store.syncBatch(input, auth);
    audit.recordedByStore(req);
    res.status(200).json(mergeSyncResults(preResults, stored));
  });

  router.get(
    '/victims',
    requireRole('coordinator', 'administrator'),
    noStore,
    async (req: Request, res: Response) => {
      const victims = await store.listVictims();
      // Liste için TEK bir özet satırı (kayıt başına bir satır değil).
      await audit.list(req, { result_count: victims.length });
      res.status(200).json({ victims } satisfies VictimListResponse);
    },
  );

  router.get(
    '/victims/:id',
    requireRole('coordinator', 'administrator'),
    noStore,
    async (req: Request, res: Response) => {
      const id = parseVictimId(req);
      const victim = await store.getVictim(id);
      if (!victim) throw victimNotFoundError();
      await audit.view(req, victim.id);
      res.status(200).json({ victim } satisfies VictimDetailResponse);
    },
  );

  // Administrator salt-okur: override yalnızca sahadaki koordinatörün yetkisidir.
  router.patch(
    '/victims/:id/override',
    requireRole('coordinator'),
    async (req: Request, res: Response) => {
      const auth = authOf(req);
      const id = parseVictimId(req);
      const body = parseBody(victimOverrideBodySchema, req.body);
      // Doğrulanan gerekçe (varsa) atılmaz; store `_override.reason` olarak kaydeder.
      // Güncelleme + VICTIM_UPDATE tek transaction'da; audit satırına gerekçe metni yazılmaz.
      const victim = await store.overrideVictim(id, body.payload, auth, {
        reason: body.reason,
      });
      if (!victim) throw victimNotFoundError();
      audit.recordedByStore(req);
      res.status(200).json({ victim } satisfies VictimOverrideResponse);
    },
  );

  // STUB: atama tablosu henüz yok; gövde doğrulanır ama hiçbir şey kalıcı kaydedilmez.
  router.post('/assignments', requireRole('coordinator'), (req: Request, res: Response) => {
    const auth = authOf(req);
    const body = parseBody(assignmentBodySchema, req.body);
    res.status(201).json({
      stub: true,
      persisted: false,
      assignment: { ...body, assigned_by: auth.user_id },
    } satisfies AssignmentStubResponse);
  });
}
