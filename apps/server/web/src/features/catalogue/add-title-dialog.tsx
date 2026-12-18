import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Film, LoaderCircle, Plus, Search } from "lucide-react";
import { toast } from "sonner";
import { api, errorMessage } from "@/lib/api";
import { queryClient, queryKeys } from "@/lib/query";
import { navigate } from "@/lib/router";
import type { CatalogueKind } from "@/lib/types";
import { EmptyState, InlineError } from "@/components/page";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FormField } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { PROVIDERS, Textarea, titleHref } from "./shared";

/** Brings a title in from TMDB or AniList, or makes one by hand, then opens it. */
export function AddTitleDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const opened = (id: string, what: string) => {
    toast.success(what);
    void queryClient.invalidateQueries({ queryKey: queryKeys.catalogueAll });
    onOpenChange(false);
    navigate(titleHref(id));
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Add a title</DialogTitle>
          <DialogDescription>Bring one in from TMDB or AniList with all its details and artwork, or make one neither has.</DialogDescription>
        </DialogHeader>
        {open && (
          <Tabs defaultValue="tmdb" className="min-w-0 gap-4">
            <TabsList>
              <TabsTrigger value="tmdb">TMDB</TabsTrigger>
              <TabsTrigger value="anilist">AniList</TabsTrigger>
              <TabsTrigger value="manual">By hand</TabsTrigger>
            </TabsList>
            <TabsContent value="tmdb">
              <FromSource source="tmdb" onAdded={opened} />
            </TabsContent>
            <TabsContent value="anilist">
              <FromSource source="anilist" onAdded={opened} />
            </TabsContent>
            <TabsContent value="manual">
              <ByHand onAdded={opened} onCancel={() => onOpenChange(false)} />
            </TabsContent>
          </Tabs>
        )}
      </DialogContent>
    </Dialog>
  );
}

interface Result {
  key: string;
  title: string;
  detail: string;
  posterUrl: string | null;
  input: { source: "tmdb"; kind: CatalogueKind; id: number } | { source: "anilist"; id: number };
}

function FromSource({ source, onAdded }: { source: "tmdb" | "anilist"; onAdded: (id: string, what: string) => void }) {
  const [kind, setKind] = useState<CatalogueKind>("show");
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [adding, setAdding] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  const tmdb = useQuery({ queryKey: queryKeys.tmdbSearch(submitted, kind), queryFn: () => api.tmdbSearch(submitted, kind), enabled: source === "tmdb" && !!submitted, staleTime: 60_000 });
  const anilist = useQuery({ queryKey: queryKeys.anilistSearch(submitted), queryFn: () => api.anilistSearch(submitted), enabled: source === "anilist" && !!submitted, staleTime: 60_000 });
  const results = source === "tmdb" ? tmdb : anilist;
  const items: Result[] =
    source === "tmdb"
      ? (tmdb.data?.items ?? []).map((r) => ({ key: `${kind}:${r.tmdbId}`, title: r.title, detail: `${r.year ?? "—"} · TMDB ${r.tmdbId}`, posterUrl: r.posterUrl, input: { source: "tmdb", kind, id: r.tmdbId } }))
      : (anilist.data?.items ?? []).map((r) => ({
          key: r.ref,
          title: r.title,
          detail: [r.year ?? "—", r.format, r.episodes ? `${r.episodes} ep` : null, `AniList ${r.anilistId}`].filter(Boolean).join(" · "),
          posterUrl: r.posterUrl,
          input: { source: "anilist", id: r.anilistId },
        }));

  const add = async (r: Result) => {
    setAdding(r.key);
    setError(null);
    try {
      const { id } = await api.catalogue.import(r.input);
      onAdded(id, `Added ${r.title}`);
    } catch (err) {
      setError(err);
    } finally {
      setAdding(null);
    }
  };

  const name = source === "tmdb" ? "TMDB" : "AniList";
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <form
        className="flex flex-col gap-2 sm:flex-row"
        onSubmit={(e) => {
          e.preventDefault();
          setSubmitted(query.trim());
        }}
      >
        {source === "tmdb" && (
          <ToggleGroup type="single" variant="outline" value={kind} onValueChange={(v) => v && setKind(v as CatalogueKind)} aria-label="Type">
            <ToggleGroupItem value="show" className="px-3">
              Show
            </ToggleGroupItem>
            <ToggleGroupItem value="movie" className="px-3">
              Movie
            </ToggleGroupItem>
          </ToggleGroup>
        )}
        <Input aria-label={`Search ${name}`} type="search" placeholder={source === "tmdb" ? "Search TMDB" : "Search AniList (anime)"} value={query} onChange={(e) => setQuery(e.target.value)} className="flex-1" />
        <Button type="submit" variant="secondary" disabled={!query.trim() || results.isFetching}>
          {results.isFetching ? <LoaderCircle className="animate-spin" /> : <Search />}
          Search
        </Button>
      </form>
      {source === "anilist" && (
        <p className="text-muted-foreground text-xs">
          For anime TMDB doesn't have. One that TMDB has as a season of a show opens that show instead.
        </p>
      )}
      <InlineError error={results.error ?? error} />
      <div className="max-h-80 overflow-y-auto rounded-md border">
        {!submitted ? (
          <EmptyState icon={Search} title={`Search ${name}`} description="Type a title and press Search." className="border-0" />
        ) : results.isPending ? (
          <div className="flex flex-col gap-2 p-2">
            {Array.from({ length: 4 }, (_, i) => (
              <Skeleton key={i} className="h-16" />
            ))}
          </div>
        ) : items.length === 0 ? (
          <EmptyState icon={Film} title="No results" description="Try another spelling, or make it by hand." className="border-0" />
        ) : (
          items.map((r) => (
            <div key={r.key} className="flex items-center gap-3 border-b p-2 last:border-b-0">
              {r.posterUrl ? <img src={r.posterUrl} alt="" loading="lazy" className="h-14 w-10 shrink-0 rounded object-cover" /> : <span className="bg-muted h-14 w-10 shrink-0 rounded" aria-hidden="true" />}
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{r.title}</span>
                <span className="text-muted-foreground font-mono text-xs">{r.detail}</span>
              </span>
              <Button size="sm" variant="outline" disabled={!!adding} onClick={() => void add(r)} aria-label={`Add ${r.title}`}>
                {adding === r.key ? <LoaderCircle className="animate-spin" /> : <Plus />}
                Add
              </Button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function ByHand({ onAdded, onCancel }: { onAdded: (id: string, what: string) => void; onCancel: () => void }) {
  const [kind, setKind] = useState<CatalogueKind>("show");
  const [title, setTitle] = useState("");
  const [originalTitle, setOriginalTitle] = useState("");
  const [releaseDate, setReleaseDate] = useState("");
  const [language, setLanguage] = useState("");
  const [isAnime, setIsAnime] = useState(false);
  const [overview, setOverview] = useState("");
  const [provider, setProvider] = useState("none");
  const [externalId, setExternalId] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const save = async () => {
    if (!title.trim()) {
      setError("Give it a title.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const { id } = await api.catalogue.create({
        kind,
        title: title.trim(),
        originalTitle: originalTitle.trim() || undefined,
        releaseDate: releaseDate || null,
        originalLanguage: language.trim() || null,
        isAnime,
        overview: overview.trim() || null,
        links: provider !== "none" && externalId.trim() ? [{ source: provider, sourceId: externalId.trim() }] : undefined,
      });
      onAdded(id, `Made ${title.trim()}`);
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="flex min-w-0 flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <ToggleGroup type="single" variant="outline" value={kind} onValueChange={(v) => v && setKind(v as CatalogueKind)} aria-label="Type" className="self-start">
        <ToggleGroupItem value="show" className="px-3">
          Show
        </ToggleGroupItem>
        <ToggleGroupItem value="movie" className="px-3">
          Movie
        </ToggleGroupItem>
      </ToggleGroup>
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField label="Title">{(p) => <Input {...p} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={500} required />}</FormField>
        <FormField label="Original title" description="In its own language; the title if left empty.">
          {(p) => <Input {...p} value={originalTitle} onChange={(e) => setOriginalTitle(e.target.value)} maxLength={500} />}
        </FormField>
        <FormField label={kind === "show" ? "First aired" : "Released"}>{(p) => <Input {...p} type="date" value={releaseDate} onChange={(e) => setReleaseDate(e.target.value)} />}</FormField>
        <FormField label="Original language" description="Its code: ja, en, ko…">
          {(p) => <Input {...p} value={language} onChange={(e) => setLanguage(e.target.value)} maxLength={10} className="font-mono" />}
        </FormField>
      </div>
      <FormField label="Overview">{(p) => <Textarea {...p} value={overview} onChange={(e) => setOverview(e.target.value)} maxLength={10_000} />}</FormField>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-2">
          <Label className="text-sm">Link it to (optional)</Label>
          <div className="flex gap-2">
            <Select value={provider} onValueChange={setProvider}>
              <SelectTrigger aria-label="Site" className="w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">No link</SelectItem>
                {Object.entries(PROVIDERS)
                  .filter(([p]) => !p.startsWith("tmdb"))
                  .map(([p, { label }]) => (
                    <SelectItem key={p} value={p}>
                      {label}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
            <Input aria-label="Its id there" placeholder="Id" value={externalId} disabled={provider === "none"} onChange={(e) => setExternalId(e.target.value)} className="font-mono" maxLength={40} />
          </div>
        </div>
        <label className="flex items-center gap-3 self-end pb-2 text-sm">
          <Switch checked={isAnime} onCheckedChange={setIsAnime} />
          Anime
        </label>
      </div>
      <p className="text-muted-foreground text-xs">A title made by hand is yours to keep: its details, seasons and pictures. Add seasons and artwork once it's made. Linked to TMDB, AniList or Kitsu later, it takes their details too, with yours winning.</p>
      <InlineError error={error && (typeof error === "string" ? error : errorMessage(error))} />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={saving}>
          {saving && <LoaderCircle className="animate-spin" />}
          Make title
        </Button>
      </DialogFooter>
    </form>
  );
}
