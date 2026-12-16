import { useState } from "react";
import { ExternalLink, LoaderCircle, Plus, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { queryKeys, useApiMutation } from "@/lib/query";
import type { CatalogueDetail } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PROVIDERS } from "./shared";

/** The link a title's details come from: it stays. */
const SOURCE_LINK = { tmdb: ["tmdb_movie", "tmdb_show"], anilist: ["anilist"], manual: [] as string[] };

/** The title on other sites: how files, add-ons and anime trackers find it, and anime seasons listed on their own. */
export function LinksTab({ detail }: { detail: CatalogueDetail }) {
  const id = detail.title.id;
  const show = detail.title.kind === "show";
  const [provider, setProvider] = useState(detail.title.isAnime ? "anilist" : "imdb");
  const [externalId, setExternalId] = useState("");
  const [season, setSeason] = useState("");
  const [offset, setOffset] = useState("");

  const add = useApiMutation(
    () =>
      api.catalogue.addLink(id, {
        provider,
        externalId: externalId.trim(),
        seasonNumber: show && season !== "" ? Number(season) : null,
        episodeOffset: offset === "" ? undefined : Number(offset),
      }),
    {
      success: "Linked",
      onSuccess: () => {
        setExternalId("");
        setSeason("");
        setOffset("");
      },
      invalidate: [queryKeys.catalogueTitle(id)],
    },
  );
  const remove = useApiMutation(({ provider, externalId }: { provider: string; externalId: string }) => api.catalogue.removeLink(id, provider, externalId), {
    success: "Link removed",
    invalidate: [queryKeys.catalogueTitle(id)],
  });

  const fixed = SOURCE_LINK[detail.title.dataSource];
  return (
    <div className="flex flex-col gap-4">
      <Card className="py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">Site</TableHead>
              <TableHead>Id</TableHead>
              {show && <TableHead>Season</TableHead>}
              <TableHead className="pr-4">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {detail.links.map((l) => {
              const site = PROVIDERS[l.provider];
              const url = site?.url?.(l.externalId);
              const source = fixed.includes(l.provider);
              return (
                <TableRow key={`${l.provider}:${l.externalId}`}>
                  <TableCell className="pl-4">
                    {site?.label ?? l.provider}
                    {source && (
                      <Badge variant="secondary" className="ml-2 text-[0.65rem]">
                        Its details come from here
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    {url ? (
                      <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline-offset-2 hover:underline">
                        {l.externalId} <ExternalLink className="size-3" />
                      </a>
                    ) : (
                      l.externalId
                    )}
                  </TableCell>
                  {show && (
                    <TableCell className="text-sm">
                      {l.seasonNumber !== null ? (
                        <>
                          Season {l.seasonNumber}
                          {l.episodeOffset ? <span className="text-muted-foreground"> · episodes from {l.episodeOffset + 1}</span> : null}
                        </>
                      ) : (
                        <span className="text-muted-foreground">The whole show</span>
                      )}
                    </TableCell>
                  )}
                  <TableCell className="pr-4 text-right">
                    {!source && (
                      <Button size="icon-sm" variant="ghost" aria-label={`Remove the ${site?.label ?? l.provider} link`} disabled={remove.isPending} onClick={() => remove.mutate({ provider: l.provider, externalId: l.externalId })}>
                        <Trash2 />
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
            {detail.links.length === 0 && (
              <TableRow>
                <TableCell colSpan={4} className="text-muted-foreground py-6 text-center text-sm">
                  Not linked anywhere yet
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Add a link</CardTitle>
          <CardDescription>
            {show
              ? "Give a season when the other site lists one season of this show as a title of its own, as AniList, MyAnimeList and Kitsu do with anime: watching it there then counts here, on that season. An offset says where its episode 1 falls in the season."
              : "Other sites' ids for it, so files, add-ons and trackers find it."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-[12rem_1fr_7rem_8rem_auto]"
            onSubmit={(e) => {
              e.preventDefault();
              if (externalId.trim()) add.mutate();
            }}
          >
            <label className="flex flex-col gap-1.5 text-sm">
              Site
              <Select value={provider} onValueChange={setProvider}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(PROVIDERS).map(([p, { label }]) => (
                    <SelectItem key={p} value={p}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              Id there
              <Input value={externalId} onChange={(e) => setExternalId(e.target.value)} placeholder={provider === "imdb" ? "tt0903747" : "12345"} className="font-mono" maxLength={40} />
            </label>
            {show && (
              <label className="flex flex-col gap-1.5 text-sm">
                Season
                <Input inputMode="numeric" value={season} onChange={(e) => setSeason(e.target.value.replace(/\D/g, ""))} placeholder="All" className="font-mono" />
              </label>
            )}
            {show && (
              <label className="flex flex-col gap-1.5 text-sm">
                Episode offset
                <Input inputMode="numeric" value={offset} onChange={(e) => setOffset(e.target.value.replace(/\D/g, ""))} placeholder="0" className="font-mono" disabled={season === ""} />
              </label>
            )}
            <Button type="submit" disabled={add.isPending || !externalId.trim()}>
              {add.isPending ? <LoaderCircle className="animate-spin" /> : <Plus />} Link
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
