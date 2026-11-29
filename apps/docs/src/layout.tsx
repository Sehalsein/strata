import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ArrowLeft, ArrowRight, Check, Copy, FileText, Menu, Search } from "lucide-react";
import { preloadSearch, SearchDialog } from "./ask/dialog";
import { cn } from "@/lib/utils";
import { GlassLink, GlassMark, Glow } from "../../landing/src/ui";
import { ARTICLES, SECTIONS, type Article } from "./articles";
import { A } from "./kit";
import { articleMarkdown } from "./markdown";
import { MobileNav } from "./mobile-nav";
import { navigate } from "./router";

export const SITE_URL = "https://strata.sehalsein.com";
/** Where this site lives; links in the Markdown copies point here. */
export const DOCS_URL = "https://docs.strata.sehalsein.com";
export const SOURCE_URL = "https://github.com/Sehalsein/strata";

/** Same page, same background as the landing site: near-black, with colour drifting behind the glass. */
export function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="dark relative min-h-svh overflow-x-clip bg-[#07080a] text-[#f5f3ef] antialiased">
      <Glow className="-top-60 left-1/3 -z-0 size-[60rem]" color="rgba(130,150,255,0.10)" />
      <Glow className="top-[40rem] -right-80 -z-0 size-[44rem]" color="rgba(242,160,90,0.06)" />
      <Nav />
      <div className="relative">{children}</div>
      <Footer />
    </div>
  );
}

function InternalLink({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  return (
    <a href={href} className={className} onClick={(e) => (e.preventDefault(), navigate(href))}>
      {children}
    </a>
  );
}

/** The landing site's floating capsule, with search in it. */
function Nav() {
  const [searching, setSearching] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && !(e.target instanceof HTMLInputElement))) {
        e.preventDefault();
        preloadSearch();
        setSearching(true);
      }
    };
    addEventListener("keydown", onKey);
    // Search by meaning needs an 8 MB model, so fetch it once the page is idle, unless the
    // visitor is saving data or on a slow connection (then it loads when search opens).
    const connection = (navigator as { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    const idle = connection?.saveData || /2g/.test(connection?.effectiveType ?? "") ? undefined : setTimeout(() => (window.requestIdleCallback ?? setTimeout)(preloadSearch), 1500);
    return () => (removeEventListener("keydown", onKey), clearTimeout(idle));
  }, []);
  return (
    <>
      <header className="pointer-events-none fixed inset-x-0 top-4 z-50 flex justify-center px-4">
        <nav className="glass pointer-events-auto flex items-center gap-1 rounded-full py-1.5 pr-1.5 pl-4">
          <InternalLink href="/" className="mr-1 flex items-center gap-2 font-semibold text-white">
            <GlassMark size={22} />
            <span>Strata</span>
            <span className="font-normal text-white/45">Docs</span>
          </InternalLink>
          <button
            type="button"
            onClick={() => setSearching(true)}
            onPointerEnter={preloadSearch}
            onFocus={preloadSearch}
            className="glass-thin ml-2 flex h-9 items-center gap-2 rounded-full px-3 text-sm text-white/55 transition-colors hover:text-white"
          >
            <Search className="size-4" />
            <span className="hidden sm:inline">Search</span>
            <kbd className="hidden rounded border border-white/15 px-1.5 font-sans text-[10px] text-white/40 md:inline">⌘K</kbd>
          </button>
          {[
            ["Website", SITE_URL],
            ["Source", SOURCE_URL],
          ].map(([label, href]) => (
            <a key={label} href={href} className="hidden rounded-full px-3 py-1.5 text-sm text-white/70 transition-colors hover:bg-white/10 hover:text-white md:inline">
              {label}
            </a>
          ))}
          <GlassLink href="/get-started/install" solid size="sm" className="ml-1">
            Set up
          </GlassLink>
        </nav>
      </header>
      {searching && <SearchDialog onClose={() => setSearching(false)} />}
    </>
  );
}

/** The guides by section. With `onPick` (the phone menu), a link hands its page to it to
 * go to, so the menu can slide away first; otherwise links go straight there. */
function Sidebar({ current, onPick }: { current: string; onPick?: (href: string) => void }) {
  return (
    <nav className="flex flex-col gap-7">
      {SECTIONS.map((section) => (
        <div key={section.name}>
          <p className="mb-2 px-3 text-xs font-semibold tracking-[0.14em] text-white/40 uppercase">{section.name}</p>
          <ul className="flex flex-col gap-0.5">
            {section.articles.map((a) => (
              <li key={a.path}>
                <a
                  href={a.path}
                  onClick={(e) => {
                    e.preventDefault();
                    if (onPick) onPick(a.path);
                    else navigate(a.path);
                  }}
                  className={cn(
                    "block rounded-xl px-3 py-1.5 text-sm transition-colors",
                    a.path === current ? "glass-thin font-medium text-white" : "text-white/60 hover:bg-white/[0.05] hover:text-white",
                  )}
                >
                  {a.title}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}

/** "On this page": the article's sections, the current one lit as you scroll. */
function Toc({ path }: { path: string }) {
  const [items, setItems] = useState<{ id: string; text: string }[]>([]);
  const [active, setActive] = useState<string>();
  useEffect(() => {
    const heads = [...document.querySelectorAll<HTMLElement>("article [data-toc]")];
    setItems(heads.map((h) => ({ id: h.id, text: h.textContent?.replace(/#$/, "") ?? "" })));
    const io = new IntersectionObserver(
      (entries) => {
        const top = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (top) setActive(top.target.id);
      },
      { rootMargin: "-90px 0px -65% 0px" },
    );
    heads.forEach((h) => io.observe(h));
    return () => io.disconnect();
  }, [path]);
  if (items.length < 2) return null;
  return (
    <div>
      <p className="mb-3 text-xs font-semibold tracking-[0.14em] text-white/40 uppercase">On this page</p>
      <ul className="flex flex-col gap-1 border-l border-white/10">
        {items.map((item) => (
          <li key={item.id}>
            <a
              href={`#${item.id}`}
              onClick={(e) => (e.preventDefault(), navigate(`#${item.id}`))}
              className={cn("-ml-px block border-l py-1 pl-3.5 text-sm transition-colors", active === item.id ? "border-white text-white" : "border-transparent text-white/50 hover:text-white")}
            >
              {item.text}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** An article: the sidebar, the text in the middle, and where you are on the right. */
export function ArticlePage({ article }: { article: Article }) {
  const [menu, setMenu] = useState(false);
  const body = useRef<HTMLElement>(null);
  const index = ARTICLES.indexOf(article);
  const prev = ARTICLES[index - 1];
  const next = ARTICLES[index + 1];
  const Body = article.body;
  useEffect(() => {
    document.title = `${article.title} · Strata Docs`;
  }, [article]);
  return (
    <div className="mx-auto grid max-w-7xl gap-10 px-5 pt-28 pb-24 sm:px-8 lg:grid-cols-[15rem_minmax(0,1fr)] xl:grid-cols-[15rem_minmax(0,1fr)_13rem]">
      <aside className="hidden lg:block">
        <div className="sticky top-28 max-h-[calc(100svh-8rem)] overflow-y-auto pr-2 pb-8">
          <Sidebar current={article.path} />
        </div>
      </aside>

      <div className="min-w-0">
        <button type="button" onClick={() => setMenu(true)} className="glass-thin mb-6 flex items-center gap-2 rounded-full px-4 py-2 text-sm text-white/80 lg:hidden">
          <Menu className="size-4" /> All guides
        </button>
        <article ref={body} className="max-w-3xl">
          <div data-md-skip className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs font-semibold tracking-[0.18em] text-white/45 uppercase">{article.section}</p>
            <MarkdownActions article={article} body={body} />
          </div>
          <h1 className="text-4xl font-semibold tracking-tight text-balance text-white sm:text-5xl">{article.title}</h1>
          <p className="mt-4 mb-10 text-lg text-pretty text-white/60">{article.summary}</p>
          <Body />
        </article>
        <div className="mt-16 grid max-w-3xl gap-3 sm:grid-cols-2">
          {prev ? <Pager article={prev} dir="prev" /> : <span />}
          {next && <Pager article={next} dir="next" />}
        </div>
      </div>

      <aside className="hidden xl:block">
        <div className="sticky top-28">
          <Toc path={article.path} />
        </div>
      </aside>

      {menu && <MobileNav onClose={() => setMenu(false)}>{(close) => <Sidebar current={article.path} onPick={(href) => close(() => navigate(href))} />}</MobileNav>}
    </div>
  );
}

/** Copy the article as Markdown (for notes, or an assistant), or open its .md copy. */
function MarkdownActions({ article, body }: { article: Article; body: RefObject<HTMLElement | null> }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    if (!body.current) return;
    const md = articleMarkdown(body.current, { site: location.origin, path: article.path });
    navigator.clipboard?.writeText(md).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  };
  return (
    <div className="flex items-center gap-1.5">
      <button type="button" onClick={copy} className="glass-thin flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-white/75 transition-colors hover:text-white">
        {copied ? <Check className="animate-in fade-in zoom-in-75 blur-in-2 size-3.5 duration-200 ease-out" /> : <Copy className="size-3.5" />}
        {copied ? "Copied" : "Copy as Markdown"}
      </button>
      <a href={`${article.path}.md`} target="_blank" rel="noreferrer" title="View as Markdown" className="glass-thin flex size-8 items-center justify-center rounded-full text-white/75 transition-colors hover:text-white">
        <FileText className="size-3.5" />
      </a>
    </div>
  );
}

function Pager({ article, dir }: { article: Article; dir: "prev" | "next" }) {
  return (
    <InternalLink href={article.path} className={cn("glass group flex flex-col gap-1 rounded-2xl px-5 py-4 transition-colors hover:bg-white/[0.08]", dir === "next" && "items-end text-right sm:col-start-2")}>
      <span className="flex items-center gap-1.5 text-xs text-white/45">
        {dir === "prev" ? <ArrowLeft className="size-3.5" /> : null}
        {dir === "prev" ? "Previous" : "Next"}
        {dir === "next" ? <ArrowRight className="size-3.5" /> : null}
      </span>
      <span className="font-medium text-white">{article.title}</span>
    </InternalLink>
  );
}

export function NotFound() {
  return (
    <div className="mx-auto flex min-h-[70svh] max-w-xl flex-col items-center justify-center gap-5 px-5 pt-28 text-center">
      <h1 className="text-4xl font-semibold tracking-tight">This page isn't here</h1>
      <p className="text-white/60">
        It may have moved. Try the <A href="/">guides</A>, or press <kbd className="glass-thin rounded px-1.5 text-sm">⌘K</kbd> to search.
      </p>
    </div>
  );
}

function Footer() {
  return (
    <footer className="relative border-t border-white/10">
      <div className="mx-auto flex max-w-7xl flex-col gap-6 px-5 py-10 text-sm text-white/50 sm:px-8 md:flex-row md:items-center md:justify-between">
        <div className="flex items-center gap-2 font-semibold text-white">
          <GlassMark size={18} /> Strata Docs
          <span className="text-xs font-normal text-white/40">© {new Date().getFullYear()} Sehal Sein</span>
        </div>
        <nav className="flex gap-6">
          <a href={SITE_URL} className="hover:text-white">
            Website
          </a>
          <a href={`${SITE_URL}/privacy`} className="hover:text-white">
            Privacy
          </a>
          <a href={SOURCE_URL} className="hover:text-white">
            Source
          </a>
        </nav>
      </div>
    </footer>
  );
}
