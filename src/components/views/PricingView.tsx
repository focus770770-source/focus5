import { useState } from 'react';
import { Building2, Check, CheckCircle2, Users } from 'lucide-react';
import { BUSINESS_PLAN_CATALOG, useFocusApp } from '../../context/FocusAppContext';
import { useI18n } from '../../i18n/I18nContext';
import type { SubscriptionPlanTier } from '../../server/types';

export function PricingView() {
  const { t, locale } = useI18n();
  const isHe = locale === 'he';
  const { formatMoney, openAuthModal, publicBootstrap } = useFocusApp();

  const [selectedTier, setSelectedTier] = useState<SubscriptionPlanTier>('growth');
  const [billing, setBilling] = useState<'monthly' | 'annual'>('annual');
  const [seatCount, setSeatCount] = useState(120);
  const [quoteSubmitted, setQuoteSubmitted] = useState(false);

  const selectedPlan =
    BUSINESS_PLAN_CATALOG.find((p) => p.tier === selectedTier) ?? BUSINESS_PLAN_CATALOG[1];
  const discount = billing === 'annual' ? 0.85 : 1;
  const extraSeats = Math.max(0, seatCount - selectedPlan.includedSeats);
  const baseAfterDiscount = Math.round(selectedPlan.monthlyPriceUsd * discount);
  const extraSeatCostAfterDiscount = Number((selectedPlan.extraSeatUsd * discount).toFixed(2));
  const totalMonthlyUsd = Math.round(
    (selectedPlan.monthlyPriceUsd + extraSeats * selectedPlan.extraSeatUsd) * discount
  );

  const comparisonRows =
    locale === 'he'
      ? [
          {
            feature: 'מושבי עובדים כלולים בבסיס',
            starter: 'עד 25 עובדים',
            growth: 'עד 100 עובדים',
            enterprise: 'עד 350 עובדים (+ הרחבה)',
          },
          {
            feature: 'צוותים, מחלקות וסניפים',
            starter: 'עד 5 צוותים',
            growth: 'ללא הגבלה',
            enterprise: 'היררכיה רב-סניפית מלאה',
          },
          {
            feature: 'אנליטיקת עומק וייצוא דוחות',
            starter: 'סיכום שבועי בסיסי',
            growth: 'מרכז אנליטיקה מלא + CSV/JSON',
            enterprise: 'אנליטיקה ארגונית + SLA מותאם',
          },
          {
            feature: 'קטלוג הטבות ותקציב FocusCoins',
            starter: 'קטלוג תקני',
            growth: 'קטלוג מותאם + תקציב חודשי',
            enterprise: 'בקרות תקציב רב-מחלקתיות + תור אישורים',
          },
          {
            feature: 'פרטיות עובדים ושפות',
            starter: 'כלול (EN + HE RTL + KA)',
            growth: 'כלול (EN + HE RTL + KA)',
            enterprise: 'כלול + יומן ביקורת מלא',
          },
        ]
      : locale === 'ka'
      ? [
          {
            feature: 'საბაზისო თანამშრომელთა ადგილები',
            starter: '25-მდე თანამშრომელი',
            growth: '100-მდე თანამშრომელი',
            enterprise: '350-მდე ადგილი (+ გაფართოება)',
          },
          {
            feature: 'გუნდები, დეპარტამენტები და ფილიალები',
            starter: '5-მდე გუნდი',
            growth: 'ულიმიტო გუნდები',
            enterprise: 'მრავალფილიალიანი იერარქია',
          },
          {
            feature: 'ანალიტიკა და რეპორტების ექსპორტი',
            starter: 'საბაზისო კვირის მიმოხილვა',
            growth: '16-KPI ანალიტიკა + CSV/JSON',
            enterprise: 'სრული ანალიტიკა + მორგებული SLA',
          },
          {
            feature: 'კორპორაციული ბენეფიტები და ბიუჯეტი',
            starter: 'სტანდარტული კატალოგი',
            growth: 'მორგებული კატალოგი + თვიური ლიმიტი',
            enterprise: 'მრავალგუნდური ბიუჯეტი და აუდიტი',
          },
          {
            feature: 'თანამშრომელთა კონფიდენციალობა და ენები',
            starter: 'ჩართულია (EN + HE RTL + KA)',
            growth: 'ჩართულია (EN + HE RTL + KA)',
            enterprise: 'ჩართულია + უცვლელი აუდიტის ჟურნალი',
          },
        ]
      : [
          {
            feature: 'Base Employee Seats Included',
            starter: 'Up to 25 seats',
            growth: 'Up to 100 seats',
            enterprise: 'Up to 350 seats (+ custom scale)',
          },
          {
            feature: 'Departments, Branches & Teams',
            starter: 'Up to 5 teams',
            growth: 'Unlimited teams',
            enterprise: 'Multi-branch executive hierarchy',
          },
          {
            feature: 'Workforce Analytics & Exports',
            starter: 'Core weekly overview',
            growth: '16-KPI Analytics + CSV/JSON',
            enterprise: 'Full org intelligence + custom SLA',
          },
          {
            feature: 'Corporate Rewards & Coin Budgets',
            starter: 'Standard perks catalog',
            growth: 'Custom catalog + monthly budget cap',
            enterprise: 'Multi-team budget governance & audit',
          },
          {
            feature: 'Employee Privacy & Multi-Language',
            starter: 'Included (EN + HE RTL + KA)',
            growth: 'Included (EN + HE RTL + KA)',
            enterprise: 'Included + immutable audit log',
          },
        ];

  const localizePlanName = (name: string) =>
    name.replace(/^FOCUS\s+(?:WORK|Rewards)\s+/i, '');

  const localizedPlanFeatures = (tier: SubscriptionPlanTier, defaultFeatures: readonly string[]) => {
    if (locale === 'he') {
      if (tier === 'starter') {
        return [
          'כולל עד 25 עובדים פעילים',
          'טיימר מיקוד ומדיניות הפרעות חכמה',
          'קטלוג הטבות ארגוניות ושוברים',
          'אנליטיקת השתתפות שבועית לצוות',
        ];
      }
      if (tier === 'growth') {
        return [
          'כולל עד 100 עובדים פעילים',
          'מבנה מחלקות וצוותים מתקדם',
          'תקציבי הטבות ארגוניים ותור אישורים',
          'ייצוא אנליטיקה מלא והגנת פרטיות מלאה',
        ];
      }
      return [
        'כולל 350+ מושבים עם תמחור נפח מותאם',
        'הרשאות רב-סניפיות ובקרת גישה מתקדמת',
        'מדיניות נקודות מותאמת ויומני ביקורת',
        'ליווי הטמעה בעדיפות גבוהה ודוחות הנהלה',
      ];
    }
    if (locale === 'ka') {
      if (tier === 'starter') {
        return [
          'მოიცავს 25-მდე თანამშრომელს',
          'ფოკუს ტაიმერი და შეწყვეტის წესები',
          'კორპორაციული ბენეფიტების კატალოგი',
          'გუნდის ყოველკვირეული ანალიტიკა',
        ];
      }
      if (tier === 'growth') {
        return [
          'მოიცავს 100-მდე თანამშრომელს',
          'მრავალდეპარტამენტული იერარქია',
          'ბენეფიტების ბიუჯეტი და დამტკიცების რიგი',
          'სრული ანალიტიკის ექსპორტი და კონფიდენციალობა',
        ];
      }
      return [
        '350+ ადგილი მოცულობითი ფასდაკლებით',
        'მრავალფილიალიანი წვდომის კონტროლი',
        'მორგებული ქულების წესები და აუდიტი',
        'პრიორიტეტული მხარდაჭერა და რეპორტინგი',
      ];
    }
    return defaultFeatures;
  };

  return (
    <div className="pb-16">
      <div className="mx-auto max-w-7xl space-y-8 px-4 pt-10 sm:px-6 lg:px-8">
        {/* Header */}
        <section className="luxury-card flex flex-col justify-between gap-4 rounded-2xl p-6 sm:flex-row sm:items-end sm:p-8">
          <div className="max-w-2xl">
            <p className="text-xs font-semibold uppercase tracking-wider text-[#8B6D1B] dark:text-[#FFE26A]">
              {isHe
                ? 'FOCUS Rewards · רישוי ארגוני B2B'
                : locale === 'ka'
                ? 'FOCUS Rewards · B2B კორპორაციული ლიცენზირება'
                : 'FOCUS Rewards · B2B Enterprise Licensing'}
            </p>
            <h1 className="font-display mt-2 text-2xl font-bold tracking-tight text-slate-950 [text-wrap:balance] dark:text-[#FFFFFF] sm:text-4xl">
              {isHe
                ? 'תוכניות תמחור לחברות וארגונים'
                : locale === 'ka'
                ? 'კორპორაციული გეგმები და ლიცენზირება'
                : 'Enterprise Plans & Seat Licensing'}
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-[#A3A3A3] sm:text-base">
              {isHe
                ? 'בחרו חבילת בסיס והתאימו את מספר מושבי העובדים. חסכו 15% במעבר לחיוב שנתי.'
                : locale === 'ka'
                ? 'აირჩიეთ კომპანიის გეგმა, მართეთ 20-დან 2,000+ ადგილამდე და დაზოგეთ 15% წლიურ ანგარიშსწორებაზე.'
                : 'Select a company tier, scale seats from 20 to 2,000+ employees, and save 15% on annual agreements.'}
            </p>
          </div>

          <div className="inline-flex shrink-0 rounded-xl border border-[#E2DED5] bg-[#F7F6F2] p-1 dark:border-white/[0.08] dark:bg-[#0A0A0A]">
            <button
              type="button"
              onClick={() => setBilling('monthly')}
              className={`min-h-[40px] rounded-lg px-4 text-xs font-semibold transition-colors ${
                billing === 'monthly'
                  ? 'btn-gold-luxury'
                  : 'text-slate-600 dark:text-[#A3A3A3]'
              }`}
            >
              {t.ui.pricingPage.monthlyLabel}
            </button>
            <button
              type="button"
              onClick={() => setBilling('annual')}
              className={`min-h-[40px] rounded-lg px-4 text-xs font-semibold transition-colors ${
                billing === 'annual'
                  ? 'btn-gold-luxury'
                  : 'text-slate-600 dark:text-[#A3A3A3]'
              }`}
            >
              {t.ui.pricingPage.annualLabel} (-15%)
            </button>
          </div>
        </section>

        {/* 3 Tier Cards */}
        <section className="grid grid-cols-1 gap-5 md:grid-cols-3">
          {BUSINESS_PLAN_CATALOG.map((plan) => {
            const isSelected = selectedTier === plan.tier;
            const monthlyDisp = Math.round(plan.monthlyPriceUsd * discount);
            const planFeatures = localizedPlanFeatures(plan.tier, plan.features);
            return (
              <article
                key={plan.tier}
                className={`flex flex-col justify-between rounded-2xl p-6 transition-colors ${
                  isSelected ? 'luxury-card-gold' : 'luxury-card'
                }`}
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold uppercase tracking-wider text-[#8B6D1B] dark:text-[#FFE26A]">
                      {localizePlanName(plan.name)}
                    </span>
                    <span className="font-mono text-xs tabular-nums text-slate-500 dark:text-[#A3A3A3]">
                      {plan.includedSeats}{' '}
                      {isHe ? 'מושבים' : locale === 'ka' ? 'ადგილი' : 'seats'}
                    </span>
                  </div>

                  <p className="mt-4 font-mono text-3xl font-bold tabular-nums text-slate-950 dark:text-[#FFFFFF]">
                    {formatMoney(monthlyDisp)}
                    <span className="font-sans text-xs font-normal text-slate-500 dark:text-[#A3A3A3]">
                      {' '}
                      {isHe ? '/ חודש' : locale === 'ka' ? '/ თვე' : '/ month'}
                    </span>
                  </p>
                  <p className="mt-1 font-mono text-xs tabular-nums text-slate-500 dark:text-[#A3A3A3]">
                    +{formatMoney(Number((plan.extraSeatUsd * discount).toFixed(2)))}{' '}
                    {isHe
                      ? 'למושב נוסף'
                      : locale === 'ka'
                      ? 'დამატებით ადგილზე'
                      : 'per extra seat'}
                  </p>

                  <ul className="mt-5 space-y-2 border-t border-[#E2DED5] pt-4 text-xs text-slate-700 dark:border-white/[0.08] dark:text-[#FFFFFF]">
                    {planFeatures.map((feat) => (
                      <li key={feat} className="flex items-start gap-2">
                        <Check
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#8B6D1B] dark:text-[#FFE26A]"
                          aria-hidden="true"
                        />
                        <span>{feat}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setSelectedTier(plan.tier);
                    setSeatCount(Math.max(20, plan.includedSeats));
                    setQuoteSubmitted(false);
                  }}
                  className={`mt-6 min-h-[42px] w-full rounded-xl px-4 text-xs font-semibold transition-colors ${
                    isSelected
                      ? 'btn-gold-luxury'
                      : 'border border-[#E2DED5] bg-[#F7F6F2] text-slate-900 hover:border-[#F5C518]/60 dark:border-white/[0.1] dark:bg-[#0A0A0A] dark:text-[#FFFFFF]'
                  }`}
                >
                  {isSelected
                    ? isHe
                      ? 'תוכנית נבחרת'
                      : locale === 'ka'
                      ? 'არჩეული გეგმა'
                      : 'Selected Plan'
                    : isHe
                    ? 'בחירת תוכנית זו'
                    : locale === 'ka'
                    ? 'გეგმის არჩევა'
                    : 'Select Tier'}
                </button>
              </article>
            );
          })}
        </section>

        {/* Custom Seat Estimator */}
        <section className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="luxury-card rounded-2xl p-6 sm:p-7 lg:col-span-7">
            <div className="flex items-center gap-2 text-xs font-semibold text-[#8B6D1B] dark:text-[#FFE26A]">
              <Building2 className="h-4 w-4" aria-hidden="true" />
              <span>
                {isHe
                  ? 'מחשבון מושבים ארגוני'
                  : locale === 'ka'
                  ? 'ადგილების და მოცულობის კალკულატორი'
                  : 'Custom Seat & Volume Estimator'}
              </span>
            </div>

            <div className="mt-5">
              <div className="flex items-center justify-between gap-3">
                <label
                  htmlFor="active-users-slider"
                  className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-[#FFFFFF]"
                >
                  <Users className="h-4 w-4 text-[#8B6D1B] dark:text-[#FFE26A]" aria-hidden="true" />
                  <span>
                    {isHe
                      ? 'סה״כ עובדים בארגון'
                      : locale === 'ka'
                      ? 'ლიცენზირებული ადგილების რაოდენობა'
                      : 'Total Licensed Company Seats'}
                  </span>
                </label>
                <span className="font-mono text-2xl font-bold tabular-nums text-slate-950 dark:text-[#FFFFFF]">
                  {seatCount}
                </span>
              </div>
              <input
                id="active-users-slider"
                type="range"
                min={20}
                max={2000}
                step={10}
                value={seatCount}
                onChange={(e) => {
                  setSeatCount(Number(e.target.value));
                  setQuoteSubmitted(false);
                }}
                className="mt-3 w-full accent-[#F5C518]"
              />
              <div className="mt-1 flex justify-between font-mono text-xs tabular-nums text-slate-400 dark:text-[#A3A3A3]">
                <span>20</span>
                <span>500</span>
                <span>1,000</span>
                <span>2,000</span>
              </div>
            </div>

            <dl className="mt-8 grid grid-cols-1 gap-6 border-t border-[#E2DED5] pt-6 dark:border-white/[0.08] sm:grid-cols-2">
              <div>
                <dt className="text-xs text-slate-500 dark:text-[#A3A3A3]">
                  {isHe
                    ? 'מחיר חבילת בסיס'
                    : locale === 'ka'
                    ? 'საბაზისო პაკეტის ფასი'
                    : 'Tier Base Fee'}{' '}
                  ({selectedPlan.includedSeats}{' '}
                  {isHe ? 'מושבים' : locale === 'ka' ? 'ადგილი' : 'seats'})
                </dt>
                <dd className="mt-1.5 font-mono text-xl font-bold tabular-nums text-slate-950 dark:text-[#FFFFFF]">
                  {formatMoney(baseAfterDiscount)}{' '}
                  {isHe ? '/ חודש' : locale === 'ka' ? '/ თვე' : '/ mo'}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500 dark:text-[#A3A3A3]">
                  {isHe
                    ? 'תוספת מושבים מעבר לבסיס'
                    : locale === 'ka'
                    ? 'დამატებითი ადგილები'
                    : 'Additional Seats Above Base'}
                </dt>
                <dd className="mt-1.5 font-mono text-xl font-bold tabular-nums text-slate-950 dark:text-[#FFFFFF]">
                  {extraSeats > 0
                    ? `${formatMoney(extraSeatCostAfterDiscount)} × ${extraSeats}`
                    : formatMoney(0)}
                </dd>
              </div>
            </dl>
          </div>

          <div className="luxury-gold-glass flex flex-col justify-between overflow-hidden rounded-2xl p-6 sm:p-8 lg:col-span-5">
            <div>
              <p className="text-xs font-bold text-[#090909]/80">
                {selectedPlan.name} ·{' '}
                {billing === 'annual'
                  ? t.ui.pricingPage.annualLabel
                  : t.ui.pricingPage.monthlyLabel}
              </p>
              <p className="mt-4 text-xs font-medium text-[#090909]/70">
                {t.ui.pricingPage.illustrativeEstimateLabel}
              </p>
              <p className="mt-2 font-mono text-5xl font-bold tracking-tight tabular-nums text-[#050505]">
                {formatMoney(totalMonthlyUsd)}
                <span className="font-sans text-base font-medium text-[#090909]/75">
                  {' '}
                  {isHe ? '/ חודש' : locale === 'ka' ? '/ თვე' : '/ mo'}
                </span>
              </p>
              {billing === 'annual' && (
                <p className="mt-2 text-xs font-bold text-[#090909]">
                  {t.ui.pricingPage.annualSavingsLabel}
                </p>
              )}
            </div>

            <div className="mt-8 space-y-2.5 border-t border-[#090909]/15 pt-6">
              {quoteSubmitted ? (
                <div className="pt-2 text-xs text-[#050505]">
                  <div className="flex items-center gap-2 font-bold text-[#050505]">
                    <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                    <span>{t.ui.pricingPage.proposalSentTitle}</span>
                  </div>
                  <p className="mt-1 leading-relaxed text-[#090909]/80">
                    {t.ui.pricingPage.proposalSentBody}
                  </p>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setQuoteSubmitted(true)}
                  className="min-h-[46px] w-full rounded-xl bg-[#090909] px-5 py-3 text-sm font-semibold text-[#FFE26A] transition-colors hover:bg-[#171717]"
                >
                  {isHe
                    ? 'בקשת הצעת מחיר לארגון'
                    : locale === 'ka'
                    ? 'ინდივიდუალური შეთავაზების მოთხოვნა'
                    : 'Request Custom Enterprise Quote'}
                </button>
              )}

              {!publicBootstrap?.demoAuthEnabled && (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {publicBootstrap?.trialEnabled !== false && (
                    <button
                      type="button"
                      onClick={() => openAuthModal('trial')}
                      className="min-h-[42px] w-full rounded-xl bg-[#050505] px-4 text-xs font-bold text-[#FFE26A] transition-colors hover:bg-[#141414]"
                    >
                      {isHe
                        ? 'התחלת תקופת ניסיון'
                        : locale === 'ka'
                        ? 'უფასო საცდელი პერიოდი'
                        : 'Start Free Trial'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => openAuthModal('owner')}
                    className={`min-h-[42px] w-full rounded-xl border border-[#090909]/30 bg-white/45 px-4 text-xs font-bold text-[#050505] transition-colors hover:bg-white/65 ${
                      publicBootstrap?.trialEnabled === false ? 'sm:col-span-2' : ''
                    }`}
                  >
                    {isHe
                      ? 'פתיחת חשבון עסקי'
                      : locale === 'ka'
                      ? 'ბიზნეს ანგარიშის შექმნა'
                      : 'Create Business Account'}
                  </button>
                </div>
              )}

              <button
                type="button"
                onClick={() =>
                  openAuthModal(
                    publicBootstrap?.demoAuthEnabled
                      ? 'roles'
                      : publicBootstrap?.setupRequired
                      ? 'setup'
                      : 'signin'
                  )
                }
                className="min-h-[42px] w-full rounded-xl border border-[#090909]/25 bg-white/35 px-4 text-xs font-bold text-[#050505] transition-colors hover:bg-white/55"
              >
                {publicBootstrap?.demoAuthEnabled
                  ? isHe
                    ? 'כניסה לסביבת הדמו העסקית'
                    : locale === 'ka'
                    ? 'ადმინის ბილინგის ნახვა'
                    : 'Preview Admin Billing Controls'
                  : isHe
                  ? 'כניסה לחשבון ארגוני'
                  : locale === 'ka'
                  ? 'კომპანიის ანგარიშში შესვლა'
                  : 'Sign In to Company Account'}
              </button>
            </div>
          </div>
        </section>

        {/* B2B Feature Comparison Table */}
        <section className="luxury-card rounded-2xl p-6 sm:p-8">
          <h2 className="font-display text-lg font-bold text-slate-950 dark:text-[#FFFFFF]">
            {isHe
              ? 'השוואת יכולות בין חבילות החברה'
              : locale === 'ka'
              ? 'ბიზნეს გეგმების შესაძლებლობების შედარება'
              : 'Business Plan Capability Comparison'}
          </h2>

          <div className="mt-5 overflow-x-auto">
            <table className="w-full min-w-[640px] border-collapse text-start text-sm">
              <thead>
                <tr className="border-b border-[#E2DED5] text-xs text-slate-500 dark:border-white/[0.08] dark:text-[#A3A3A3]">
                  <th className="py-3 pe-4 text-start font-medium">
                    {isHe ? 'יכולת ארגונית' : locale === 'ka' ? 'შესაძლებლობა' : 'Capability'}
                  </th>
                  <th className="py-3 pe-4 text-start font-semibold text-slate-800 dark:text-[#FFFFFF]">
                    Starter
                  </th>
                  <th className="py-3 pe-4 text-start font-semibold text-[#8B6D1B] dark:text-[#FFE26A]">
                    Growth
                  </th>
                  <th className="py-3 text-start font-semibold text-slate-950 dark:text-[#FFFFFF]">
                    Enterprise
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2DED5] dark:divide-white/[0.08]">
                {comparisonRows.map((row) => (
                  <tr
                    key={row.feature}
                    className="hover:bg-[#F7F6F2]/70 dark:hover:bg-white/[0.03]"
                  >
                    <td className="py-3.5 pe-4 font-medium text-slate-950 dark:text-[#FFFFFF]">
                      {row.feature}
                    </td>
                    <td className="py-3.5 pe-4 text-xs text-slate-600 dark:text-[#A3A3A3]">
                      {row.starter}
                    </td>
                    <td className="py-3.5 pe-4 text-xs font-medium text-[#8B6D1B] dark:text-[#FFE26A]">
                      {row.growth}
                    </td>
                    <td className="py-3.5 text-xs text-slate-600 dark:text-[#A3A3A3]">
                      {row.enterprise}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
