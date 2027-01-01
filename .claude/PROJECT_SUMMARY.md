# PROJECT SUMMARY — Alpha Studio Backend

**Last Updated:** 2027-01-01 · **Session:** 45 · **Setup baseline:** 2026-11-22 · **applied:** 2026-11-22 · **mode:** upgrade

> Trạng thái hiện tại, không phải changelog (`archive/PROJECT_SUMMARY_v1.md` hết hiệu lực). **Chỉ cập nhật file này khi trạng thái đổi:** `Last Updated` + `Session`, Trạng thái (`⏳/🚧/✅`), Giả định/Cấu trúc/Phụ thuộc, xoá TODO xong (không giữ `[x]`), sửa drift theo code. **Giữ gọn:** `Ghi chú` ≤ ~120 ký tự (*cái gì* + symbol chính; quy ước/bẫy/schema theo `AGENTS.md`). Vượt ~6KB ⇒ dọn trước khi thêm.

## 1. Tổng quan

- **Stack:** Node.js ESM (`>=18`), Express 5, Mongoose 8 (`npm`) → Fly.io (`alpha-studio-backend`).
- **Xong khi:** `npm run check`, `npm test`, health + smoke (local/test).
- **Contract & Storage:** JSON `{ success, message, data }`, JWT, CORS; MongoDB Atlas, Cloudinary, B2 (`.data/` local).

## 2. Trạng thái

| Hạng mục | TT | File chính | Ghi chú |
|---|---|---|---|
| Auth, users, roles | 🔶 | `server/routes/auth.js`, `server/middleware/auth.js` | `tokenVersion` revocation, ẩn reset fields; chờ smoke sandbox |
| CMS (Course/Job/Partner/Prompt), tin & dịch vụ | ✅ | `server/routes/{articles,serviceCategories}.js`, `server/utils/articleViews.js` | `vi` bắt buộc (`en` tuỳ chọn); `contentSections` 9 kind (`videos` hỗ trợ `urlEn`/`posterEn`/YouTube); `/services` |
| Bình luận, xem & tải | ✅ | `server/routes/{comments,toolDownloads}.js`, `server/utils/viewCooldown.js` | `Comment` `article`; `viewCooldown` 6h; `$inc` tải (`vietyaku`, `vocabflip`, `crm`, `mesh-optimizer`), `versions` `.`→`_`, `serviceDownloads` |
| VietYaku & MeshOpt release | ✅ | `server/routes/{vietyaku,meshOptimizer}.js` | VietYaku B2 + APK fallback; Mesh Optimizer B2 `mesh-optimizer-app/version.json` + DB cache |
| Workflow & event library | ✅ | `server/routes/{workflow,eventLibrary}.js` | Phân quyền 2 tầng project/doc; escape regex `searchUsers` (AI Skills Library đã gỡ) |
| Cloud Desktop + agents | ⏸️ | `server/routes/cloud.js`, `server/config/hostConnections.js`, `server/models/{HostMachine,CloudSession}.js` | Tắt mềm mặc định (`ENABLE_{HOST_CLOUD,FLOW_AGENT,OPENCLAW}=false` → 503, bỏ cron, chat đi thẳng `gcli`) |
| CRM & đóng gói | ✅ | `server/routes/crm.js`, `server/utils/{crmRelease,crmDeviceIdentity,fcmPush}.js`, `server/middleware/crmGzip.js`, `scripts/release-to-b2.js` | `crmGzip`, Ed25519 identity/4x4 pin, FCM v1 wake push, mobile session/cooldown, DB-outage 503 & shutdown drain |
| AI pricing & models | 🚧 | `server/utils/{aiPricing,aiProvider,lumiCatalog}.js` | **1 credit = 10đ** (`CREDIT_UNIT_VND`); `3.1-flash-lite` 130/510 Cr, `3.8-flash` 380/3180 Cr/1M, trial 1000 Cr; chờ `migrate-credit-unit-10vnd` + deploy (`ai`, `interior`, `ledStudio`) |
| B2 orphan & retention | ✅ | `server/routes/admin.js`, `server/{retention,migrations}/` | `collectReferencedKeys` + `extractSectionB2Keys`: Article, `APP_RELEASE_PREFIXES` (`vocabflip/vietyaku/crm/mesh-optimizer-app/`), `LedStudioPreset` |
| Nạp credit (Casso V2) | 🚧 | `server/routes/payment.js`, `server/utils/{cassoWebhook,transactionCleanup}.js` | Verify `X-Casso-Signature`; cộng credit trong DB transaction; quá 30' → `timeout`, vẫn khớp; chờ smoke prod |
| XML sitemap | ✅ | `server/routes/sitemap.js` | Public/indexable (gồm `/contact`, `/studio/led-studio`, `/studio/mesh-optimizer`; `/studio/ai-skills` đã gỡ) |
| LumiStage Cloud/PRO | ✅ | `server/routes/ledStudio.js`, `server/routes/ledStudioWorkspace{,Admin}.js`, `server/utils/{lumiProExporters,ledWorkspacePolicy}.js`, `scripts/publish-stagepack.mjs` | Vé HMAC, PRO, `stage_pack` B2, Workspace V24 (`5/10` slot, B2 private, share/review + fallback legacy); admin list/download (lẻ + batch, bỏ file của admin)/xoá asset (chỉ khi hết tham chiếu + đã tải) |
| VocabFlip study analytics | ✅ | `server/models/Vocab.js`, `server/routes/vocab.js`, `server/migrations/m0/{indexPlan,audit}.js` | `VocabStudySession`, `VocabReviewLog` (+ M0 indexes/audit); 6 routes `/api/vocab/{study-sessions,review-logs,analytics/heatmap}` (`tz_offset_minutes`, 400d clamp); public `cardId` & private `sourceCardId` |
| Automated tests | ✅ | `test/`, `server/` | `vocab-{analytics,fsrs}` 16/16 & `mongodb-m0-*` 15/15 pass; `npm test` 379/386 (7 lỗi có sẵn ngoài diff `led-studio-routes`/`mesh-optimizer`/`vietyaku`); `npm run check` OK |

## 3. Giả định đang giữ

| Giả định | Giá trị | Nguồn |
|---|---|---|
| Env ESM | `import 'dotenv/config'` đầu `server/index.js` | Bẫy hoisting |
| Index prod | `autoIndex: false`; qua `db:m0:audit` / migration | `server/db/connection.js` |
| B2 trong HTML | Quét bằng `extractB2KeysFromHtml` | `test/storage-orphan-html.test.js` |
| VocabFlip FSRS | `lapses, stability, difficulty, fsrs_state, fsrs_step`: omit giữ, `null` xoá, bản cũ `0`/`null` (FE normalize); BE deploy trước, không index/backfill | `server/routes/vocab.js`, `test/vocab-fsrs.test.js` |
| Trust proxy | `1` hop trên Fly/prod (`resolveTrustProxy`) | `server/config/trustProxy.js`, `server/index.js` |

## 4. Cấu trúc

```text
server/index.js   entrypoint, startup, cron
server/{routes,models,middleware,utils}/  HTTP, schemas, auth, helpers + KIT.md
server/{migrations,retention}/  migrations & retention
scripts/ · test/  release/B2/M0 CLIs · node:test suites
```

## 5. Kiến trúc và refresh

`Client -> route/middleware -> model -> MongoDB/B2`; agents auth `x-agent-secret`.

| Sau khi ghi | Refresh / invalidate | Cơ chế | Hậu quả quên |
|---|---|---|---|
| Auth/role | Token/permission & client | `tokenVersion` + client | Quyền cũ / 401 |
| Schema/index | `DATABASE.md` + `db:m0:audit` | Thủ công | Drift, mất TTL/index |
| B2 field/HTML | `collectReferencedKeys()` + test | Thủ công + test | Xoá nhầm file sống |
| Cloud/agent API | FE + host/flow caller + test | Thủ công | Treo session |
| Cache/release | Invalidate / B2 trước DB | `resolveCrmLatestRelease` / tay | Bản cũ / lệch đếm |

## 6. Phụ thuộc ngoài

- MongoDB Atlas, Fly.io, Cloudinary, B2, Casso, OpenClaw, GCLI; secret chỉ ở `.env` / Fly secrets (xem `.env.example`).

## 7. Known Issues & TODOs

### Cao
- [ ] Dependency audit: 2 critical (ngoài diff).
- [ ] View backfill tx & public write sanitization: kiểm trước deploy.
- [ ] Cân nhắc `MONGODB_MIN_POOL_SIZE=2` trên Fly.

### Trung bình
- [ ] Thiếu forgot-password & email verification (`register` còn enumerable).
- [ ] Auth patch (`test/auth-security.test.js`) & VocabFlip FSRS / Lào Cai chờ smoke.

### Thấp
- [ ] Chưa có OpenAPI/Swagger, ESLint/Prettier; `getLicenseSecret` bỏ fallback `JWT_SECRET` riêng.
