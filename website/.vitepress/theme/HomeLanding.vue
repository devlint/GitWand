<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { data as blogPosts } from './blog.data'
import { adventBadge, resolveNow } from './advent/advent-state'
import AdventHome from './advent/AdventHome.vue'
import HeroCover from './home/HeroCover.vue'
import { HOME, type Locale } from './home/strings'

// scripts/bump-version.sh rewrites LATEST and the `whatsNew:` lines. The `badge`
// sentences are written by hand at each minor version, in the five languages.
const LATEST = '4.0.0'
const NEWS: Record<Locale, { badge: string; whatsNew: string }> = {
  en: {
    badge: 'v4.0 — the Workspace: several agents on one repository, a branch each, and conflicts seen before the merge',
    whatsNew: "What's new in v4.0",
  },
  fr: {
    badge: 'v4.0 — le Workspace : plusieurs agents sur un dépôt, chacun sa branche, et les conflits vus avant la fusion',
    whatsNew: 'Nouveautés v4.0',
  },
  es: {
    badge: 'v4.0 — el Workspace: varios agentes en un repositorio, cada uno en su rama, y los conflictos vistos antes de fusionar',
    whatsNew: 'Novedades v4.0',
  },
  'pt-BR': {
    badge: 'v4.0 — o Workspace: vários agentes em um repositório, cada um em sua branch, e os conflitos vistos antes do merge',
    whatsNew: 'Novidades v4.0',
  },
  'zh-CN': {
    badge: 'v4.0 — 工作区：多个代理在同一仓库中各用各的分支，合并前就能看到冲突',
    whatsNew: 'v4.0 新特性',
  },
}

// English for everyone; the other languages are opt-in, as in the app.
const LOCALES: { code: Locale; label: string; title: string }[] = [
  { code: 'en', label: 'EN', title: 'English' },
  { code: 'fr', label: 'FR', title: 'Français' },
  { code: 'es', label: 'ES', title: 'Español' },
  { code: 'pt-BR', label: 'PT', title: 'Português (Brasil)' },
  { code: 'zh-CN', label: '中', title: '简体中文' },
]
const locale = ref<Locale>('en')
const s = computed(() => HOME[locale.value])

const RELEASES = 'https://github.com/devlint/GitWand/releases'
const file = (name: string) => `${RELEASES}/download/v${LATEST}/GitWand_${LATEST}_${name}`
// The release page in the server's HTML, the visitor's own installer once mounted.
const downloadUrl = ref(RELEASES)
const advent = ref<{ text: string; href: string } | null>(null)
onMounted(() => {
  const ua = navigator.userAgent
  if (/Mac/.test(ua)) downloadUrl.value = file('universal.dmg')
  else if (/Win/.test(ua)) downloadUrl.value = file('x64-setup.exe')
  else if (/Linux/.test(ua) && !/Android/.test(ua)) downloadUrl.value = file('amd64.AppImage')
  advent.value = adventBadge(resolveNow(location.search, new Date()))
})

const STOPS = [
  { img: '/screenshots/task-session.webp', w: 1600, h: 890 },
  { img: '/screenshots/task-files.webp', w: 1600, h: 1078 },
  { img: '/screenshots/task-integration.webp', w: 1600, h: 725 },
]
const COMMANDS = [
  { cmd: 'npm i -g @gitwand/cli', href: '/guide/cli' },
  { cmd: 'code --install-extension gitwand.gitwand-vscode', href: '/guide/vscode' },
  { cmd: 'claude mcp add gitwand -- npx -y @gitwand/mcp', href: '/ai-agents' },
]
const copiedAt = ref<number | null>(null)
async function copy(i: number) {
  try {
    await navigator.clipboard.writeText(COMMANDS[i].cmd)
    copiedAt.value = i
    setTimeout(() => { copiedAt.value = null }, 1800)
  } catch {
    /* clipboard unavailable: the text can still be selected */
  }
}
// GitWand, GitHub Desktop, GitKraken; one row per `cmpRows`.
const COMPARE = [['yes', 'no', 'ai'], ['yes', 'yes', 'no'], ['yes', 'no', 'no'], ['yes', 'no', 'yes']]
const latestPost = blogPosts[0]
</script>

<template>
  <div class="home" :lang="locale">
    <section class="hero wrap">
      <div class="top">
        <a class="badge" :href="advent?.href ?? '/changelog'">{{ advent?.text ?? NEWS[locale].badge }}</a>
        <div class="langs" role="group" aria-label="Language">
          <button v-for="l in LOCALES" :key="l.code" type="button" :title="l.title" :aria-pressed="locale === l.code" @click="locale = l.code">{{ l.label }}</button>
        </div>
      </div>
      <AdventHome />
      <h1><span v-for="part in s.h1" :key="part">{{ part }} </span></h1>
      <p class="h2">{{ s.h2 }}</p>
      <p class="sub">{{ s.sub }}</p>
      <p class="links">
        <a class="cta" :href="downloadUrl">{{ s.cta }}</a>
        <a href="/guide/workspace">{{ s.guide }}</a>
        <a href="/changelog">{{ NEWS[locale].whatsNew }}</a>
      </p>
      <p class="meta">{{ s.meta }}</p>
      <HeroCover :s="s" />
    </section>

    <section class="wrap path">
      <h2>{{ s.pathTitle }}</h2>
      <p class="lead">{{ s.pathSub }}</p>
      <div class="lane">
        <svg class="fork" viewBox="0 0 60 90" aria-hidden="true"><path class="trunk" d="M12 0V90" /><circle class="base" cx="12" cy="14" r="6" /><path class="branch" d="M12 14C12 56 48 40 48 90" /></svg>
        <span class="main-name" aria-hidden="true">main</span>
        <div v-for="(stop, i) in s.stops" :key="i" class="stop">
          <div class="stop-text">
            <p class="stop-name">{{ stop.name }}</p>
            <h3>{{ stop.title }}</h3>
            <p>{{ stop.text }}</p>
          </div>
          <img :src="STOPS[i].img" :alt="stop.alt" :width="STOPS[i].w" :height="STOPS[i].h" loading="lazy" />
        </div>
        <svg class="join" viewBox="0 0 60 90" aria-hidden="true"><path class="trunk" d="M12 0V90" /><path class="branch" d="M48 0C48 50 12 34 12 76" /><circle class="merge" cx="12" cy="76" r="7" /></svg>
      </div>
    </section>

    <section class="wrap hit">
      <div>
        <h2>{{ s.hitTitle }}</h2>
        <p class="lead">{{ s.hitText }}</p>
        <p class="small">{{ s.hitNote }}</p>
      </div>
      <svg viewBox="0 0 640 330" role="img" :aria-label="s.hitAlt">
        <path class="trunk" d="M0 165H640" /><circle class="base" cx="40" cy="165" r="6" />
        <path class="branch" d="M40 165C100 165 90 70 150 70H270C330 70 330 165 390 165" />
        <path class="branch b2" d="M40 165C100 165 90 260 150 260H270C330 260 330 165 390 165" />
        <circle class="node" cx="180" cy="70" r="5.5" /><circle class="node" cx="250" cy="70" r="5.5" /><circle class="node b2" cx="215" cy="260" r="5.5" />
        <text class="mono" x="150" y="46">fix-login</text><text class="mono" x="150" y="292">rate-limits</text>
        <rect class="clash" x="390" y="128" width="222" height="74" rx="10" />
        <text class="mono" x="410" y="159">src/auth/session.ts</text><text class="warn" x="410" y="184">{{ s.hitDecide }}</text>
      </svg>
    </section>

    <section class="wrap engine">
      <div class="engine-text">
        <h2>{{ s.engTitle }}</h2>
        <p class="lead">{{ s.engText }}</p>
        <p class="small">{{ s.engFact }} <a href="https://github.com/devlint/GitWand/tree/main/benchmark">{{ s.engFactLink }}</a></p>
        <p class="links"><a href="/conflict-engine">{{ s.engCta }}</a></p>
      </div>
      <ol class="hunks">
        <li>
          <pre><span class="gone">export const limits = { perMinute: 60 };</span>
<span class="kept">export const limits = { perMinute: 120, burst: 20 };</span></pre>
          <p><b class="ok">{{ s.engDone }}</b> {{ s.engRules[0] }} <code>one_side_change</code></p>
        </li>
        <li>
          <pre><span class="kept">import { readCookie } from "../http";</span></pre>
          <p><b class="ok">{{ s.engDone }}</b> {{ s.engRules[1] }} <code>same_change</code></p>
        </li>
        <li class="open">
          <pre><span><i>fix-login</i>  if (!session || expired(session)) return null;</span>
<span><i>rate-limits</i>  if (expired(session)) throw new Error("expired");</span></pre>
          <p><b class="warn">{{ s.engOpen }}</b> {{ s.engRules[2] }} <code>complex</code></p>
        </li>
      </ol>
    </section>

    <section class="wrap own">
      <h2>{{ s.ownTitle }}</h2>
      <dl>
        <div v-for="[name, text] in s.own" :key="name"><dt>{{ name }}</dt><dd>{{ text }}</dd></div>
      </dl>
    </section>

    <section class="wrap two">
      <div>
        <h2>{{ s.twoTitle }}</h2>
        <p class="lead">{{ s.twoText }}</p>
        <p class="links"><a href="/guide/desktop">{{ s.twoLink }}</a></p>
      </div>
      <img src="/screenshots/classic-commit.webp" :alt="s.twoAlt" width="2160" height="1350" loading="lazy" />
    </section>

    <section class="wrap else">
      <h2>{{ s.elseTitle }}</h2>
      <div v-for="([name, text], i) in s.else" :key="name" class="way">
        <p><a :href="COMMANDS[i].href">{{ name }}</a> {{ text }}</p>
        <button type="button" :aria-label="`${s.copy}: ${COMMANDS[i].cmd}`" @click="copy(i)"><code>{{ COMMANDS[i].cmd }}</code><span aria-live="polite">{{ copiedAt === i ? s.copied : s.copy }}</span></button>
      </div>
    </section>

    <section class="wrap cmp">
      <h2>{{ s.cmpTitle }}</h2>
      <div class="scroll">
        <table>
          <thead><tr><td /><th scope="col">GitWand</th><th scope="col">GitHub Desktop</th><th scope="col">GitKraken</th></tr></thead>
          <tbody>
            <tr v-for="(row, i) in s.cmpRows" :key="row">
              <th scope="row">{{ row }}</th>
              <td v-for="(v, j) in COMPARE[i]" :key="j" :class="v"><span v-if="v === 'ai'">{{ s.cmpAi }}</span><span v-else role="img" :aria-label="v">{{ v === 'yes' ? '✓' : '✗' }}</span></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="links"><a href="/compare/">{{ s.cmpLink }}</a></p>
    </section>

    <section id="download" class="wrap get">
      <h2>{{ s.dlTitle }}</h2>
      <ul>
        <li><a :href="file('universal.dmg')">macOS</a><span>{{ s.dlMac }}, .dmg</span><code>brew install --cask devlint/tap/gitwand</code></li>
        <li><a :href="file('x64-setup.exe')">Windows</a><span>.exe, .msi</span><code>winget install Devlint.GitWand</code></li>
        <li><a :href="file('amd64.AppImage')">Linux</a><span>.AppImage</span><span class="packages"><a :href="file('amd64.deb')">.deb</a> <a :href="`${RELEASES}/download/v${LATEST}/GitWand-${LATEST}-1.x86_64.rpm`">.rpm</a></span></li>
      </ul>
      <p class="links"><a href="/guide/getting-started">{{ s.dlAll }}</a></p>
    </section>

    <section class="wrap faq">
      <h2>{{ s.faqTitle }}</h2>
      <div><details v-for="[q, a] in s.faq" :key="q"><summary>{{ q }}</summary><p>{{ a }}</p></details></div>
    </section>

    <section class="wrap end">
      <p v-if="latestPost">{{ s.blog }}<a :href="latestPost.url">{{ latestPost.title }}</a></p>
      <p>{{ s.people }}<span><a href="https://github.com/devlint">devlint</a>, <a href="https://github.com/t1gu1">t1gu1</a>, <a href="https://github.com/devlint/GitWand/blob/main/CONTRIBUTING.md">{{ s.peopleYou }}</a></span></p>
      <p>{{ s.sponsor }}<a href="https://github.com/sponsors/devlint">{{ s.sponsorCta }}</a></p>
    </section>
  </div>
</template>

<style scoped>
.home { background: var(--nc-canvas); color: var(--nc-text); font-family: var(--nc-font-sans); overflow-x: clip; }
.wrap { max-width: 1240px; margin: 0 auto; padding: clamp(56px, 7.5vw, 112px) clamp(20px, 4vw, 48px) 0; }
.home p, .home h1, .home h2, .home h3, .home ul, .home ol, .home dl, .home dd { margin: 0; padding: 0; border: 0; }
.home h1 { max-width: 20ch; font-size: clamp(2.6rem, 6.2vw, 5rem); line-height: 1; font-weight: 650; letter-spacing: -0.038em; color: var(--nc-neutral-100); }
.home h1 span { display: block; }
.home h2 { max-width: 24ch; font-size: clamp(1.75rem, 3.3vw, 2.7rem); line-height: 1.08; font-weight: 650; letter-spacing: -0.03em; color: var(--nc-neutral-100); text-wrap: balance; }
.home h3 { font-size: clamp(1.2rem, 1.8vw, 1.45rem); line-height: 1.2; font-weight: 600; letter-spacing: -0.015em; color: var(--nc-neutral-100); }
.home .lead { margin-top: 16px; max-width: 58ch; font-size: clamp(1rem, 1.3vw, 1.125rem); line-height: 1.6; color: var(--nc-neutral-300); }
.home .small { margin-top: 14px; max-width: 58ch; font-size: 0.95rem; line-height: 1.6; color: var(--nc-neutral-400); }
.home a { color: var(--nc-accent-300); text-decoration: underline; text-decoration-color: var(--nc-accent-700); text-underline-offset: 5px; }
.home a:hover { color: var(--nc-accent-100); text-decoration-color: currentColor; }
.home :is(a, button, summary):focus-visible { outline: 2px solid var(--nc-accent-400); outline-offset: 4px; border-radius: 4px; }
.home .links { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 28px; margin-top: 24px; }
.home code { font-family: var(--nc-font-mono); font-size: 0.86em; color: var(--nc-neutral-300); background: none; padding: 0; }
.home img { display: block; width: 100%; height: auto; border: 1px solid var(--nc-neutral-800); border-radius: 12px; }

/* The drawn lines, the same ones from the hero to the merge. */
.home svg path, .home svg circle { fill: none; stroke-width: 2; stroke-linecap: round; }
.trunk { stroke: var(--nc-neutral-700); }
.branch, .node { stroke: var(--nc-accent-400); }
.b2 { stroke: #60a5fa; }
.home svg .base { stroke: var(--nc-neutral-500); fill: var(--nc-canvas); }
.home svg .node { fill: var(--nc-canvas); }
.home svg .merge { stroke: #10b981; fill: var(--nc-canvas); stroke-width: 2.5; }

.hero { padding-top: clamp(20px, 2.5vw, 32px); }
.top { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px 32px; margin-bottom: clamp(32px, 5vw, 64px); font-size: 0.92rem; }
.home .badge { line-height: 1.5; color: var(--nc-neutral-300); }
.langs { display: flex; flex: none; gap: 2px; }
.langs button { min-width: 36px; height: 32px; border-radius: 6px; font-size: 0.8rem; font-weight: 600; color: var(--nc-neutral-400); }
.langs button:hover { color: var(--nc-neutral-100); }
.langs button[aria-pressed="true"] { color: var(--nc-neutral-100); background: var(--nc-surface); }
.home .h2 { margin-top: 18px; font-size: clamp(1.25rem, 2.1vw, 1.75rem); line-height: 1.25; font-weight: 500; letter-spacing: -0.015em; color: var(--nc-accent-300); }
.home .sub { margin-top: 16px; max-width: 62ch; font-size: clamp(1rem, 1.4vw, 1.2rem); line-height: 1.55; color: var(--nc-neutral-300); }
.home .cta { padding: 13px 22px; border-radius: 9px; background: #7c3aed; color: #fff; font-weight: 600; text-decoration: none; }
.home .cta:hover { background: #6d28d9; color: #fff; }
.home .meta { margin: 16px 0 clamp(24px, 3vw, 40px); font-size: 0.92rem; color: var(--nc-neutral-400); }

.lane { position: relative; margin-top: 36px; padding-left: clamp(64px, 8vw, 104px); }
.lane::before, .lane::after { content: ""; position: absolute; top: 88px; bottom: 88px; width: 2px; }
.lane::before { left: 11px; background: var(--nc-neutral-700); }
.lane::after { left: 47px; background: var(--nc-accent-400); }
.fork, .join { position: absolute; left: 0; width: 60px; height: 90px; }
.fork { top: 0; } .join { bottom: 0; }
.main-name { position: absolute; left: 30px; top: 4px; font: 0.85rem var(--nc-font-mono); color: var(--nc-neutral-400); }
.stop { position: relative; display: grid; grid-template-columns: minmax(0, 4fr) minmax(0, 8fr); gap: clamp(24px, 4vw, 56px); align-items: start; padding: 64px 0 0; }
.stop:last-of-type { padding-bottom: 72px; }
.stop::before { content: ""; position: absolute; z-index: 1; top: 68px; left: calc(-1 * clamp(64px, 8vw, 104px) + 41px); width: 10px; height: 10px; border: 2px solid var(--nc-accent-400); border-radius: 50%; background: var(--nc-canvas); }
.home .stop-name { margin-bottom: 12px; font: 600 1rem var(--nc-font-mono); color: var(--nc-accent-300); }
.stop-text p:last-child { margin-top: 12px; line-height: 1.6; color: var(--nc-neutral-300); }

.hit, .engine, .two { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 6fr); gap: clamp(32px, 6vw, 88px); align-items: center; }
.hit svg { width: 100%; height: auto; }
.hit text { font: 15px var(--nc-font-sans); fill: var(--nc-neutral-200); }
.hit text.mono { font-family: var(--nc-font-mono); }
.hit text.warn { fill: #fbbf24; }
.clash { fill: color-mix(in srgb, #fbbf24 9%, var(--nc-canvas)); stroke: #fbbf24; stroke-width: 1.5; }

.home .hunks { list-style: none; border-top: 1px solid var(--nc-neutral-800); }
.hunks li { padding: 18px 0; border-bottom: 1px solid var(--nc-neutral-800); }
.hunks pre { margin: 0; overflow-x: auto; font: 0.86rem/1.75 var(--nc-font-mono); color: var(--nc-neutral-400); }
.hunks .gone { text-decoration: line-through; color: var(--nc-neutral-600); }
.hunks li p { margin-top: 8px; font-size: 0.92rem; color: var(--nc-neutral-400); }
.hunks li code { float: right; color: var(--nc-neutral-500); }
.hunks b { margin-right: 8px; font-weight: 600; }
.ok { color: var(--nc-settled); }
b.warn { color: #fbbf24; }
.hunks .open pre { font-size: 0.92rem; color: var(--nc-neutral-100); }
.hunks .open i { font-style: normal; color: var(--nc-accent-300); }

.home .own dl { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 clamp(32px, 6vw, 88px); margin-top: 32px; }
.own dl div { padding: 22px 0; border-top: 1px solid var(--nc-neutral-800); }
.own dt { font-size: 1.15rem; font-weight: 600; color: var(--nc-neutral-100); }
.home .own dd { margin-top: 8px; max-width: 54ch; line-height: 1.6; color: var(--nc-neutral-300); }

.two { grid-template-columns: minmax(0, 4fr) minmax(0, 7fr); }

.else h2 { margin-bottom: 28px; }
.way { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 12px 40px; align-items: center; padding: 16px 0; border-top: 1px solid var(--nc-neutral-800); }
.way p { line-height: 1.55; color: var(--nc-neutral-300); }
.way p a { margin-right: 10px; font-weight: 600; }
.way button { display: flex; gap: 18px; align-items: center; min-width: 0; max-width: 100%; padding: 11px 14px; border: 1px solid var(--nc-neutral-800); border-radius: 8px; }
.way button:hover { border-color: var(--nc-accent-500); }
.way button code { overflow-x: auto; white-space: nowrap; scrollbar-width: none; }
.way button span { font-size: 0.85rem; color: var(--nc-accent-300); }

.scroll { margin-top: 28px; overflow-x: auto; }
.home table { display: table; width: 100%; min-width: 620px; margin: 0; border-collapse: collapse; }
.home :is(tr, th, td) { border: 0; background: none; }
.home :is(th, td) { padding: 14px 16px 14px 0; border-bottom: 1px solid var(--nc-neutral-800); font-size: 0.98rem; font-weight: 400; text-align: left; color: var(--nc-neutral-300); }
.home thead th { font-weight: 600; color: var(--nc-neutral-100); }
td.yes { color: var(--nc-settled) !important; } td.no { color: var(--nc-neutral-600) !important; }

.home .get ul { list-style: none; margin-top: 28px; }
.get li { display: grid; grid-template-columns: 9rem minmax(0, 1fr) auto; gap: 6px 24px; align-items: baseline; padding: 18px 0; border-top: 1px solid var(--nc-neutral-800); color: var(--nc-neutral-400); }
.get li > a { font-size: 1.3rem; font-weight: 600; }
.packages { display: flex; gap: 18px; }

.faq { display: grid; grid-template-columns: minmax(0, 4fr) minmax(0, 8fr); gap: 24px clamp(32px, 6vw, 88px); }
.faq details { border-top: 1px solid var(--nc-neutral-800); }
.faq summary { padding: 18px 0; font-size: 1.08rem; font-weight: 600; color: var(--nc-neutral-100); cursor: pointer; }
.home .faq details p { max-width: 64ch; padding: 0 0 22px 18px; line-height: 1.65; color: var(--nc-neutral-300); }

.end { display: grid; gap: 18px; padding-bottom: clamp(56px, 7vw, 96px); }
.end p { display: flex; flex-wrap: wrap; gap: 6px 18px; font-size: 0.98rem; line-height: 1.6; color: var(--nc-neutral-400); }

@media (max-width: 860px) {
  .hit, .engine, .two, .faq, .stop, .home .own dl { grid-template-columns: minmax(0, 1fr); }
  .way { grid-template-columns: minmax(0, 1fr); }
  .way button { width: 100%; justify-content: space-between; }
  .get li { grid-template-columns: minmax(0, 1fr); }
  .top { flex-direction: column-reverse; }
  .hunks pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  .home table { min-width: 0; }
  .home :is(th, td) { padding: 12px 10px 12px 0; font-size: 0.85rem; }
  .home thead th { font-size: 0.78rem; }
}
</style>
