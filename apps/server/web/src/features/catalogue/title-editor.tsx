import { useState, type ComponentProps } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, LoaderCircle, Lock, LockOpen, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { api, errorMessage } from "@/lib/api";
import { relativeTime } from "@/lib/format";
import { queryClient, queryKeys, useApiMutation } from "@/lib/query";
import { Link, navigate } from "@/lib/router";
import { EDITABLE_FIELDS, type CatalogueDetail, type CatalogueKind, type EditableField, type TitlePatch } from "@/lib/types";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorAlert, InlineError, KeyValue, KeyValueList, Page, PageSkeleton } from "@/components/page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { ArtworkTab } from "./artwork-tab";
import { LinksTab } from "./links-tab";
import { MoreTab } from "./more-tab";
import { SeasonsTab } from "./seasons-tab";
import { FETCHED_LINKS, KIND_LABEL, listOf, SOURCE_LABEL, SourceBadge, Textarea, yearOf } from "./shared";
import { SourcesTab } from "./sources-tab";

/** The sites a title's details come from, by name ("TMDB and AniList"). */
const sitesOf = (d: CatalogueDetail) => listOf(d.sources.filter((s) => s.provider !== "manual").map((s) => SOURCE_LABEL[s.provider]));
/** Whether it's linked to any site details are fetched from. */
const fetchable = (d: CatalogueDetail) => d.links.some((l) => FETCHED_LINKS[l.provider]);

/** Everything about one title, to change. */
export function TitleEditor({ id }: { id: string }) {
  const detail = useQuery({ queryKey: queryKeys.catalogueTitle(id), queryFn: () => api.catalogue.get(id) });
  const [removing, setRemoving] = useState(false);

  const refresh = useApiMutation(() => api.catalogue.refresh(id), {
    success: (d) => (d.failed.length ? `Brought in again, but not from ${d.failed.map((f) => f.link).join(", ")}: ${d.failed[0]!.message}` : "Brought in again from every site (what you set stayed)"),
    onSuccess: (d) => queryClient.setQueryData(queryKeys.catalogueTitle(id), d),
    invalidate: [queryKeys.catalogueAll],
  });

  if (detail.isPending) return <PageSkeleton cards={2} />;
  if (detail.error || !detail.data)
    return (
      <Page>
        <BackLink />
        <ErrorAlert error={detail.error} title="Couldn't load this title" onRetry={() => void detail.refetch()} />
      </Page>
    );

  const d = detail.data;
  const t = d.title;
  const year = yearOf(t.releaseDate);
  return (
    <Page>
      <div className="flex flex-col gap-3">
        <BackLink />
        <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0 space-y-1.5">
            <h1 className="text-2xl font-semibold tracking-tight">
              {t.title}
              {year && <span className="text-muted-foreground font-normal"> ({year})</span>}
            </h1>
            <div className="flex flex-wrap items-center gap-1.5 text-sm">
              <Badge variant="outline">{KIND_LABEL[t.kind]}</Badge>
              <SourceBadge source={t.dataSource} />
              {t.isAnime && <Badge variant="outline">Anime</Badge>}
              {t.detailLevel === "stub" && <Badge variant="secondary">Stub</Badge>}
              {t.editedAt && d.locks.length > 0 && <Badge variant="accent">Edited {relativeTime(t.editedAt)}</Badge>}
              <span className="text-muted-foreground text-xs">
                {!sitesOf(d)
                  ? fetchable(d)
                    ? "Linked, but not fetched yet."
                    : "Kept by hand: never refreshed."
                  : t.detailLevel === "full"
                    ? `Details from ${sitesOf(d)}.`
                    : "Only what a list or search gave so far."}
              </span>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {fetchable(d) && (
              <Button variant="outline" onClick={() => refresh.mutate()} disabled={refresh.isPending}>
                {refresh.isPending ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}
                Refresh
              </Button>
            )}
            <Button variant="outline" className="text-destructive" onClick={() => setRemoving(true)}>
              <Trash2 /> Delete
            </Button>
          </div>
        </header>
      </div>

      <Tabs defaultValue="details" className="gap-4">
        <div className="-mx-1 overflow-x-auto px-1">
          <TabsList>
            <TabsTrigger value="details">Details</TabsTrigger>
            <TabsTrigger value="sources">Sources</TabsTrigger>
            <TabsTrigger value="artwork">Artwork</TabsTrigger>
            {t.kind === "show" && <TabsTrigger value="seasons">Seasons</TabsTrigger>}
            <TabsTrigger value="links">Links</TabsTrigger>
            <TabsTrigger value="more">Cast & more</TabsTrigger>
          </TabsList>
        </div>
        <TabsContent value="details">
          <DetailsTab key={t.updatedAt} detail={d} />
        </TabsContent>
        <TabsContent value="sources">
          <SourcesTab detail={d} />
        </TabsContent>
        <TabsContent value="artwork">
          <ArtworkTab detail={d} />
        </TabsContent>
        {t.kind === "show" && (
          <TabsContent value="seasons">
            <SeasonsTab detail={d} />
          </TabsContent>
        )}
        <TabsContent value="links">
          <LinksTab detail={d} />
        </TabsContent>
        <TabsContent value="more">
          <MoreTab detail={d} />
        </TabsContent>
      </Tabs>

      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={`Delete ${t.title}?`}
        description={
          !fetchable(d)
            ? "It's gone for good, with its seasons, episodes and pictures, and anything watched in it loses its place."
            : `It's taken out with its pictures and your changes. It comes back from ${sitesOf(d) || "the sites it's linked to"} the next time someone opens or searches for it.`
        }
        confirmLabel="Delete"
        onConfirm={async () => {
          try {
            await api.catalogue.remove(id);
          } catch (err) {
            toast.error(errorMessage(err));
            throw err;
          }
          toast.success(`Deleted ${t.title}`);
          queryClient.removeQueries({ queryKey: queryKeys.catalogueTitle(id) });
          void queryClient.invalidateQueries({ queryKey: queryKeys.catalogueAll });
          navigate("/backoffice/catalogue");
        }}
      />
    </Page>
  );
}

function BackLink() {
  return (
    <Button variant="ghost" size="sm" className="-ml-2 self-start" asChild>
      <Link href={`/backoffice/catalogue${sessionStorage.getItem("catalogue:search") ?? ""}`}>
        <ArrowLeft /> Catalogue
      </Link>
    </Button>
  );
}

type Draft = Record<EditableField, string | boolean>;

const toDraft = (d: CatalogueDetail): Draft => {
  const t = d.title;
  return {
    title: t.title,
    originalTitle: t.originalTitle,
    originalLanguage: t.originalLanguage ?? "",
    overview: t.overview ?? "",
    tagline: t.tagline ?? "",
    releaseDate: t.releaseDate ?? "",
    lastAirDate: t.lastAirDate ?? "",
    status: t.status ?? "",
    runtimeMin: t.runtimeMin === null ? "" : String(t.runtimeMin),
    isAnime: t.isAnime,
    adult: t.adult,
  };
};

/** The draft's value as the API takes it. */
function valueOf(field: EditableField, v: string | boolean): TitlePatch[EditableField] {
  if (typeof v === "boolean") return v;
  const s = v.trim();
  if (field === "runtimeMin") return s === "" ? null : Number(s);
  if (field === "title" || field === "originalTitle") return s;
  return s === "" ? null : s;
}

function DetailsTab({ detail }: { detail: CatalogueDetail }) {
  const t = detail.title;
  const [draft, setDraft] = useState<Draft>(() => toDraft(detail));
  const [kind, setKind] = useState<CatalogueKind>(t.kind);
  const [error, setError] = useState<unknown>(null);
  const original = toDraft(detail);
  const changed = EDITABLE_FIELDS.filter((f) => draft[f] !== original[f]);
  const dirty = changed.length > 0 || kind !== t.kind;
  const locked = new Set(detail.locks);
  const sites = sitesOf(detail);
  const fromSource = !!sites;

  const save = useApiMutation(
    () => {
      const patch: TitlePatch = {};
      for (const f of changed) (patch as Record<string, unknown>)[f] = valueOf(f, draft[f]);
      if (kind !== t.kind) patch.kind = kind;
      if (patch.title === "" || patch.originalTitle === "") throw new Error("The title can't be empty.");
      if (patch.runtimeMin !== undefined && patch.runtimeMin !== null && !(Number.isInteger(patch.runtimeMin) && patch.runtimeMin >= 0)) throw new Error("The runtime is a number of minutes.");
      return api.catalogue.update(t.id, patch);
    },
    {
      success: fromSource ? `Saved. What you changed wins over ${sites}'s.` : "Saved",
      silentError: true,
      onSuccess: (d) => {
        queryClient.setQueryData(queryKeys.catalogueTitle(t.id), d);
        setDraft(toDraft(d));
        setError(null);
      },
      invalidate: [queryKeys.catalogueAll],
    },
  );

  const unlock = useApiMutation((field: EditableField) => api.catalogue.unlock(t.id, field), {
    success: (_, f) => `${FIELD_LABEL[f]} given back to ${sites}`,
    invalidate: [queryKeys.catalogueTitle(t.id), queryKeys.catalogueAll],
  });

  const set = (field: EditableField) => (v: string | boolean) => setDraft((d) => ({ ...d, [field]: v }));
  const label = (field: EditableField) => (
    <span className="flex items-center gap-1.5">
      {FIELD_LABEL[field]}
      {draft[field] !== original[field] && <span className="bg-primary size-1.5 rounded-full" aria-label="changed" />}
      {locked.has(field) && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button" className="text-muted-foreground hover:text-foreground -my-1 inline-flex items-center gap-1 rounded px-1 text-xs" onClick={() => unlock.mutate(field)} aria-label={`Unlock ${FIELD_LABEL[field]}`}>
              <Lock className="size-3" /> Locked
            </button>
          </TooltipTrigger>
          <TooltipContent>
            Set here, so it wins over {sites}. Click to give it back to them.
          </TooltipContent>
        </Tooltip>
      )}
    </span>
  );

  const text = (field: EditableField, props: ComponentProps<typeof Input> = {}) => (
    <div className="flex flex-col gap-2">
      <Label htmlFor={`f-${field}`}>{label(field)}</Label>
      <Input id={`f-${field}`} value={draft[field] as string} onChange={(e) => set(field)(e.target.value)} {...props} />
    </div>
  );

  return (
    <TooltipProvider>
    <div className="grid gap-6 lg:grid-cols-[1fr_18rem]">
      <Card>
        <CardHeader>
          <CardTitle>Details</CardTitle>
          <CardDescription>
            {fromSource ? (
              <>
                From {sites}, merged (see Sources). A field you change here wins over theirs <Lock className="inline size-3" />, through every refresh, until you give it back <LockOpen className="inline size-3" />.
              </>
            ) : (
              "Made by hand: every field is yours."
            )}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="flex flex-col gap-5"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate(undefined, { onError: setError });
            }}
          >
            {t.dataSource === "manual" && (
              <div className="flex flex-col gap-2">
                <Label>Type</Label>
                <ToggleGroup type="single" variant="outline" value={kind} onValueChange={(v) => v && setKind(v as CatalogueKind)} className="self-start">
                  <ToggleGroupItem value="show" className="px-3">
                    Show
                  </ToggleGroupItem>
                  <ToggleGroupItem value="movie" className="px-3">
                    Movie
                  </ToggleGroupItem>
                </ToggleGroup>
              </div>
            )}
            <div className="grid gap-5 sm:grid-cols-2">
              {text("title", { maxLength: 500, required: true })}
              {text("originalTitle", { maxLength: 500, required: true })}
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="f-overview">{label("overview")}</Label>
              <Textarea id="f-overview" rows={5} value={draft.overview as string} onChange={(e) => set("overview")(e.target.value)} maxLength={10_000} />
            </div>
            {text("tagline", { maxLength: 500 })}
            <div className="grid gap-5 sm:grid-cols-2 md:grid-cols-3">
              {text("releaseDate", { type: "date" })}
              {kind === "show" && text("lastAirDate", { type: "date" })}
              {text("status", { maxLength: 60, placeholder: kind === "show" ? "Returning Series, Ended…" : "Released, In Production…", list: "title-statuses" })}
              {text("runtimeMin", { inputMode: "numeric", className: "font-mono", placeholder: "Minutes" })}
              {text("originalLanguage", { maxLength: 10, className: "font-mono", placeholder: "ja, en…" })}
            </div>
            <datalist id="title-statuses">
              {["Released", "Returning Series", "Ended", "Canceled", "In Production", "Planned", "Post Production"].map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
            <div className="flex flex-wrap gap-6">
              {(["isAnime", "adult"] as const).map((f) => (
                <div key={f} className="flex items-center gap-3">
                  <Switch id={`f-${f}`} checked={draft[f] as boolean} onCheckedChange={set(f)} />
                  <Label htmlFor={`f-${f}`}>{label(f)}</Label>
                </div>
              ))}
            </div>
            <InlineError error={error} />
            <div className="flex gap-2">
              <Button type="submit" disabled={!dirty || save.isPending}>
                {save.isPending && <LoaderCircle className="animate-spin" />}
                Save changes
              </Button>
              {dirty && (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setDraft(original);
                    setKind(t.kind);
                    setError(null);
                  }}
                >
                  Discard
                </Button>
              )}
            </div>
          </form>
        </CardContent>
      </Card>

      <Card className="self-start">
        <CardHeader>
          <CardTitle>About it</CardTitle>
        </CardHeader>
        <CardContent>
          <KeyValueList>
            <KeyValue k="Id" mono>
              <span className="break-all">{t.id}</span>
            </KeyValue>
            <KeyValue k="Genres">{detail.genres.length ? detail.genres.map((g) => g.name).join(", ") : "—"}</KeyValue>
            <KeyValue k="Rating">{t.voteAverage ? `${t.voteAverage.toFixed(1)} (${(t.voteCount ?? 0).toLocaleString()} votes)` : "—"}</KeyValue>
            <KeyValue k="Popularity" mono>
              {t.popularity?.toFixed(1) ?? "—"}
            </KeyValue>
            <KeyValue k="Languages">{detail.translations.length ? `${detail.translations.length} translations` : "—"}</KeyValue>
            <KeyValue k="Next refresh">{!fetchable(detail) ? "Never" : t.refreshAfter ? (t.refreshAfter < Date.now() ? "When next opened" : new Date(t.refreshAfter).toLocaleDateString()) : "When first opened"}</KeyValue>
            <KeyValue k="Changed">{t.editedAt ? relativeTime(t.editedAt) : "Never"}</KeyValue>
          </KeyValueList>
        </CardContent>
      </Card>
    </div>
    </TooltipProvider>
  );
}

const FIELD_LABEL: Record<EditableField, string> = {
  title: "Title",
  originalTitle: "Original title",
  originalLanguage: "Original language",
  overview: "Overview",
  tagline: "Tagline",
  releaseDate: "Released / first aired",
  lastAirDate: "Last aired",
  status: "Status",
  runtimeMin: "Runtime (minutes)",
  isAnime: "Anime",
  adult: "Adult",
};
