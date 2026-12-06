# دليل نشر ECHO يدوياً

الملف ده فيه كل حاجة محتاجها عشان تنشر المشروع بنفسك.

---

## طريقة 1: نشر على Vercel مباشرة (الأسهل — 5 دقايق)

1. افتح https://vercel.com وسجّل دخول
2. اضغط **Add New → Project**
3. لو عندك المشروع على GitHub: اختار المستودع وعملّ Import
   - أو اسحب وارمي المجلد: اضغط **Deploy** واختار مجلد `echo` بعد فك الضغط (لازم تكون فاك الضغط الأول)
4. سيب خانة Environment Variables فاضية — كل حاجة اختيارية والتطبيق شغال بدونها
5. اضغط **Deploy** واستنى دقيقتين
6. خلاص! الموقع هيبقى جاهز على رابط زي: `https://echo-xxxx.vercel.app`

> ملحوظة: قبل ما ترفع المجلد، امسح منه مجلدات `node_modules` و`.next` لو موجودة (مش موجودين في الملف المضغوط أصلاً).

---

## طريقة 2: رفع على GitHub الأول وبعدين Vercel (لو عايز Git)

1. افتح https://github.com/new واعمل مستودع جديد اسمه `echo` (خليه Public لو هتربطه بـ Vercel المجاني)
2. فك ضغط الملف وادخل جوه مجلد `echo` في الترمينال:
   ```bash
   cd echo
   git init
   git add .
   git commit -m "ECHO with all overhaul updates"
   git branch -M main
   git remote add origin https://github.com/USERNAME/echo.git
   git push -u origin main
   ```
3. على Vercel: **Add New → Project → Import** المستودع بتاعك → **Deploy**

---

## طريقة 3: النشر على Cloudflare Workers — Staging (الوجهة المعتمدة)

الفرع `infra/cloudflare-staging-prep` جهّز كل حاجة: إعداد vinext الرسمي
(vinext 1.4.7) وملفي `vite.config.ts` + `cloudflare.config.ts` (اسم الـ
Worker: `echo-staging`)، ومسار Next.js الأصلي شغال زي ما هو. كل الاختبارات
المحلية عدّت (917 وحدة + 71 e2e + 47 مزامنة + البناءين)، وحجم الـ Worker
فعليًا 2.77 MiB خام من حدود 64 MiB (يعني ≈4% بس — الحد القديم 3 MiB
اتلغى من Cloudflare خالص).

الخطوات (من جوه مجلد المشروع):
```bash
bun install --frozen-lockfile
bun run build:vinext     # بناء محلي للتأكيد
bunx cf auth login       # تسجيل دخول مرة واحدة (بدون حساب؟ جرّب: bunx cf deploy --dry-run)
bun run deploy:vinext    # بناء + نشر echo-staging في أمر واحد
```

بعد النشر حطّ الأسرار اللي محتاجها (كلها اختيارية — التطبيق شغال من غيرها):
```bash
bunx cf workers secrets update TRAKT_CLIENT_ID --worker echo-staging
# والباقي بنفس الطريقة (شوف الجدول تحت)
```

> ده نشر **staging** بس. مفيش نشر إنتاج ولا لمس لـ DNS ولا نسخة Vercel
> الحالية غير بقرار المالك بعدين — التفاصيل الكاملة في
> `ECHO_HUMAN_HANDOFF/CLOUDFLARE_SETUP.md` و
> `docs/runbooks/CLOUDFLARE_STAGING_RUNBOOK.md`.

---

## إلغاء الرفع المجدول (لو موجود عندك على Vercel)

1. ادخل على https://vercel.com وافتح المشروع القديم (echo-wheat-one)
2. من فوق: تبويب **Crons** (أو Settings → Cron Jobs) — لو فيه أي مهمة مجدولة (زي weekly digest) امسحها
3. تبويب **Deployments** — لو فيه Deploy Hooks احذفها برضه عشان مفيش رفع تلقائي
4. لو عايز توقف المشروع القديم خالص: **Settings → General → Pause** أو احذفه من الـ menu

---

## متغيرات البيئة (كلها اختيارية!)

التطبيق شغال 100% من غير أي إعدادات. لو حبيت تطوّر الأداء بعدين:

| المتغير | الفايدة | ازاي تجيبه |
|---|---|---|
| `NEXT_PUBLIC_RAWG_API_KEY` | يشغّل كتالوج الألعاب (RAWG) — من غيره قسم الألعاب مقفول بأمان | https://rawg.io/apidocs (مجاني) |
| `NEXT_PUBLIC_SUPABASE_URL` | يشغّل المزامنة السحابية الاختيارية (حسابات اسم مستخدم + كلمة مرور) | من لوحة تحكم Supabase |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | المفتاح العام للمزامنة (RLS هو الحامي الفعلي) | من لوحة تحكم Supabase |
| `UPSTASH_REDIS_REST_URL` | تخزين مؤقت للطلبات (مش ضروري) | https://upstash.com (مجاني) |
| `UPSTASH_REDIS_REST_TOKEN` | مع التوكن بتاع Upstash | اختياري |

> **تنبيه أمان:** مفتاح Europeana **لا يجوز** وضعه في أي متغير
> `NEXT_PUBLIC_*` — هو الآن سر سيرفر فقط (انظر الجدول تحت). المفتاح
> العام الوحيد المسموح في المتصفح هو مفتاح RAWG.

### متغيرات بوقت البناء مقابل أسرار بوقت التشغيل (مهم جداً)

متحوّلات `NEXT_PUBLIC_*` بيتعملها تضمين (inline) **داخل حزمة المتصفح وقت
البناء** — لازم تكون موجودة في `.env` **قبل** أمر البناء. أما أسرار
السيرفر (تحت) فبتتقرا وقت الطلب وممكن تتضيف بأي وقت من غير إعادة بناء.

**أسرار السيرفر (runtime secrets):** اكتبها بأمر `cf` بتاع Cloudflare (أو من
لوحة التحكم) — عمرها ما تصل للمتصفح:

| السر | الفايدة | ازاي تجيبه |
|---|---|---|
| `TRAKT_CLIENT_ID` | أفلام ومسلسلات من Trakt (بروكسي سيرفر) | https://trakt.tv/oauth/applications |
| `IGDB_CLIENT_ID` + `IGDB_CLIENT_SECRET` | ألعاب من IGDB (بروكسي + Twitch OAuth) | https://api-docs.igdb.com |
| `TMDB_READ_ACCESS_TOKEN` | أفلام ومسلسلات من TMDB (بروكسي — التوكن عمره ما يوصل للمتصفح) | https://www.themoviedb.org/settings/api → API Read Access Token |
| `GOOGLE_BOOKS_API_KEY` | كتب من Google Books (بروكسي) | Google Cloud Console → Books API |
| `EUROPEANA_API_KEY` | كتب وكوميكس من Europeana (بروكسي — المفتاح عمره ما يوصل للمتصفح، والصور بعنصر مفتوح الحقوق فقط) | https://pro.europeana.eu (تسجيل مجاني) |

**أعلام التفعيل (build flags):** لازم تتضبط مع متغيرات البناء:

| العلم | يشغّل |
|---|---|
| `NEXT_PUBLIC_TRAKT_ENABLED=1` | Trakt في واجهة البحث |
| `NEXT_PUBLIC_IGDB_ENABLED=1` | IGDB في واجهة البحث |
| `NEXT_PUBLIC_TMDB_ENABLED=1` | TMDB في واجهة البحث |
| `NEXT_PUBLIC_GBOOKS_ENABLED=1` | رفّ Google Books المنفصل |
| `NEXT_PUBLIC_EUROPEANA_ENABLED=1` | Europeana (كتب + كوميكس) |

**MangaDex محتاج صفر إعدادات** (بدون مفاتيح — البروكسي بيطبّق سياسة
الاستخدام تلقائياً: بيانات وأغلفة فقط، من غير فصول، مع تحية معدّل الطلبات).

مثال ملف `.env` كامل قبل البناء:

```bash
NEXT_PUBLIC_RAWG_API_KEY=<مفتاحك>
NEXT_PUBLIC_TRAKT_ENABLED=1
NEXT_PUBLIC_IGDB_ENABLED=1
NEXT_PUBLIC_TMDB_ENABLED=1
NEXT_PUBLIC_GBOOKS_ENABLED=1
NEXT_PUBLIC_EUROPEANA_ENABLED=1
```

ملاحظة مهمة: `integrations` في `/api/health` بتفرّق بوضوح بين ثلاث مستويات
لكل مزوّد: `credentials` (السر موجود على السيرفر) و`buildFlag` (العلم اتجمّع
في حزمة المتصفح) و`registryEnabled` (بوابة الترخيص مسموحة) — وجود السر
لوحده **مش** دليل إن ميزة المزوّد ظهرت في المتصفح. الاختبار الحقيقي
النهائي: اعمل بحث فعلي في التطبيق المنشور (جرب "Dune" في الأفلام
و"One Piece" في المانجا). وفيه فحص أعلى: `/api/health?verify=1` بيعمل
نداء حقيقي واحد لكل مزوّد مضبوط ويقولك `verified: true/false`.

الدليل الكامل للإنتاج: `ECHO_HUMAN_HANDOFF/CLOUDFLARE_SETUP.md` —
وللتجربة: `docs/runbooks/CLOUDFLARE_STAGING_RUNBOOK.md`.

**ملاحظات مهمة (نسخة 1.3.0):**

- **مفيش أي ذكاء اصطناعي في التطبيق**: ميزات Ask ECHO وTaste Companion
  وweekly digest اتشالت بقرار المالك، ومفيش مفتاح AI خالص. الوضع موثّق في
  `docs/AI_POSTURE.md`.
- **الحسابات اسم مستخدم + كلمة مرور بس** — من غير بريد إلكتروني ولا Google
  ولا GitHub ولا استعادة كلمة مرور: لو نسيت كلمة المرور الحساب السحابي
  بيقفل نهائياً (بياناتك المحلية والتصدير مش بتتأثر). استخدم التطبيق من
  غير حساب عادي زي ما هو.
- Cloudflare هو وجهة الاستضافة المعتمدة (مش Vercel).

---

## التعديلات الجديدة اللي في النسخة دي (25 ملف)

- بحث واعي بالتصنيفات في كل المصادر السبعة
- توسيع مكتبة المحتوى (demoCatalogue)
- شاشة Discover بتدعم كل الأنواع السبعة
- تحديثات على كل الـ providers: AniList, Kitsu, TVMaze, IMDb, RAWG, Open Library
- تحسينات على Onboarding وMap Screen والـ i18n والـ export/import
- سكريبت اختبار جديد: `scripts/test-overhaul.ts`

## التشغيل محلياً (اختياري)

```bash
cd echo
npm install
npm run dev
# افتح http://localhost:3000
```

لازم Node.js إصدار 20.9 أو أحدث.
