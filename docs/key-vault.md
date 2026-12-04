# خزنة مفاتيح حساب نواة AI

هذه الخدمة تفصل مفاتيح المزوّدين عن المحادثات والذاكرة والمرفقات وملفات التصدير. الواجهة تستدعي دالة Supabase باسم `key-vault` بجلسة المستخدم؛ تتحقق الدالة من الجلسة عبر `auth.getUser(jwt)` وتشتق صاحب السجل منها. لا تقبل معرّف حساب من جسم الطلب.

تُحفظ القيم في جدول `nawa_provider_keys` مشفرة بـ AES-256-GCM، مع nonce عشوائي جديد لكل كتابة. تربط البيانات الموثقة الإضافية الحساب والمزوّد ورقم النسخة بالنص المشفر؛ نقل ciphertext بين حسابين أو مزوّدين أو نسختين يفشل. مفتاح التشفير الرئيسي موجود في أسرار الخادم فقط، وملكية `CryptoKey` غير قابلة للاستخراج. هذا تشفير في النقل والتخزين، وليس تشفيرًا من طرف إلى طرف؛ الخدمة تستطيع فك المفتاح لإرساله إلى صاحب الحساب بعد التحقق.

## النشر

1. طبّق migration `supabase/migrations/20261204000100_provider_key_vault.sql` على مشروع Supabase المستخدم في `js/cloud-config.js`. لا تغيّر migration المحادثات القديمة. الجدول الجديد لا يمنح `anon` أو `authenticated` أي وصول مباشر، ودالة الكتابة SQL متاحة لـ `service_role` فقط.
2. أنشئ قيمة عشوائية من 32 بايت بترميز Base64 القياسي، واحفظها سرًا باسم `NAWA_VAULT_MASTER_KEY` عبر إدارة أسرار Supabase. مثال لتوليد القيمة محليًا: `node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64'))"`. لا تضع الناتج في شفرة الويب أو Git أو المحادثة أو ملف متتبّع. إذا استخدمت ملف أسرار، اجعله مؤقتًا خارج المستودع أو مسارًا مستثنى من Git ومرّره إلى `supabase secrets set --env-file` ثم احذفه وفق سياسة جهازك.
3. انشر الدالة: `supabase functions deploy key-vault --project-ref epifpqoyqrrxojeviuyp`. تبقى `verify_jwt = true` في `supabase/config.toml`. لا تستخدم `--no-verify-jwt` لعلاج أخطاء الدخول.
4. يقرأ المدخل `SUPABASE_SECRET_KEYS` و`SUPABASE_PUBLISHABLE_KEYS` بصيغة JSON ذات المفتاح `default`، أو متغيري الخدمة القديمين `SUPABASE_SERVICE_ROLE_KEY` و`SUPABASE_ANON_KEY` عند غياب الصيغة الجديدة. هذه أسرار خدمة Supabase المهيّأة للبيئة؛ لا تُرسل للواجهة. غياب مفتاح الخدمة أو مفتاح التشفير يعيد فشلًا صريحًا، ولا ينشئ تخزينًا نصيًا بديلًا.
5. أصول الويب المسموحة افتراضيًا هي `https://el3omdaz.github.io` ونسخة الكمبيوتر على `localhost` أو `127.0.0.1` بالمنافذ 4781 و4782. لإضافة نطاق واجهة آخر، اضبط `NAWA_VAULT_ALLOWED_ORIGINS` على أصول كاملة مفصولة بفواصل، دون مسار أو wildcard. تُقبل الطلبات الخادمة بلا `Origin` فقط بعد التحقق من JWT المستخدم.

احتفظ بالمفتاح الرئيسي ضمن إدارة الأسرار والنسخ الاحتياطي المناسبة للخادم. تغييره عشوائيًا يجعل القيم السابقة غير قابلة للفك؛ تدويره يحتاج مهمة إعادة تشفير موثقة قبل استبداله. الإصدار الحالي لا ينفّذ تدويرًا تلقائيًا.

## واجهة الطلبات

كل العمليات `POST` عبر `cloud.functions.invoke('key-vault', { body })`. المزوّد أحد `kie`, `openrouter`, `piapi`, `openai`, `anthropic`, `google`.

- `{action:'list'}` يعيد `{entries:[...]}`، بما فيها سجلات الحذف.
- `{action:'get',provider}` يعيد `{entry}`. المزوّد الذي لم يُحفظ يعيد `revision:0`, `deleted:true`, `key:null`.
- `{action:'save',provider,key,expectedRevision}` يحفظ نسخة جديدة عند تطابق رقم النسخة. يقبل المفتاح 1–4096 محرف ASCII ظاهر دون فراغات أو محارف تحكم.
- `{action:'remove',provider,expectedRevision}` ينشئ tombstone بدل إزالة رقم النسخة، ليمنع جهازًا قديمًا من إحياء المفتاح المحذوف.

كل `entry` له `provider`, `key`, `revision`, `deleted`, `updatedAt`. لا تُعاد قيمة المفتاح المحذوف. لا تُخزَّن المفاتيح النصية أو JWTs في رسائل الخطأ أو سجلات الخدمة. كل الردود `Cache-Control: no-store, private`، ولا تُعدّّل مفاتيح الحساب الآخر.

تعارض نسخة يعيد HTTP 409 و`code:'revision_conflict'` و`currentRevision`؛ يجب تحميل الحالة الجديدة قبل اتخاذ قرار جديد. غياب التهيئة أو فشل فك التشفير أو التخزين يعيد HTTP 503 و`code:'vault_unavailable'`. لا يعتبر الحفظ نجاحًا في فحص المزوّد، ولا يعتبر المفتاح متزامنًا قبل نجاح استجابة الخادم.

## التحقق

شغّل `node --test tests/key-vault-server.test.mjs tests/key-vault-entry.test.mjs`. الاختبارات تغطي فك/تشفير حقيقيًا، nonce مختلفًا، منع نقل ciphertext بين الحسابات والمزوّدين والنسخ، الملكية، CAS، الحذف وتحديثات الأجهزة القديمة، الإدخال وحدود الحجم وCORS وأخطاء لا تكشف الأسرار. اختبار المدخل يترجم TypeScript ويشغّل ربط المصادقة والقراءة بمحاكاة SDK، بما فيها متغيرات الأسرار القديمة والجديدة؛ لا يستبدل اختبار Deno أو Postgres فعليًا. لا تستخدم مفاتيح مزوّدين فعلية. تشغيل الاختبارات المحلية لا يثبت نشر migration أو الدالة أو تهيئة سر الخادم؛ يلزم فحص نشر مستقل في المشروع الهدف.

المراجع: [Supabase getUser](https://supabase.com/docs/reference/javascript/auth-getuser)، [مصادقة الدوال](https://supabase.com/docs/guides/functions/auth)، [رؤوس المصادقة](https://supabase.com/docs/guides/functions/auth-headers)، [صلاحيات دوال Postgres](https://supabase.com/docs/guides/database/functions).
