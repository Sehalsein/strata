import { ExternalLink } from "lucide-react";
import type { CatalogueDetail } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

/** What the title's source says of its people, ratings, trailers and languages (changed there, not here). */
export function MoreTab({ detail }: { detail: CatalogueDetail }) {
  const cast = detail.credits.filter((c) => c.role === "cast");
  const crew = detail.credits.filter((c) => c.role === "crew");
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle>Cast</CardTitle>
          <CardDescription>The first {cast.length || "few"}, in billing order.</CardDescription>
        </CardHeader>
        <CardContent>
          {cast.length ? (
            <ul className="grid gap-1.5 text-sm sm:grid-cols-2">
              {cast.map((c) => (
                <li key={c.ord} className="min-w-0 truncate">
                  {c.name}
                  {c.character && <span className="text-muted-foreground"> as {c.character}</span>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground text-sm">None listed.</p>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Crew</CardTitle>
        </CardHeader>
        <CardContent>
          {crew.length ? (
            <ul className="grid gap-1.5 text-sm sm:grid-cols-2">
              {crew.map((c) => (
                <li key={c.ord} className="min-w-0 truncate">
                  {c.name}
                  {c.job && <span className="text-muted-foreground"> · {c.job}</span>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground text-sm">None listed.</p>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Trailers and clips</CardTitle>
        </CardHeader>
        <CardContent>
          {detail.videos.length ? (
            <ul className="flex flex-col gap-1.5 text-sm">
              {detail.videos.map((v) => (
                <li key={`${v.site}:${v.key}`} className="flex min-w-0 items-center gap-2">
                  {v.site === "YouTube" ? (
                    <a href={`https://www.youtube.com/watch?v=${encodeURIComponent(v.key)}`} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-1 underline-offset-2 hover:underline">
                      <span className="truncate">{v.name ?? v.key}</span> <ExternalLink className="size-3 shrink-0" />
                    </a>
                  ) : (
                    <span className="truncate">{v.name ?? v.key}</span>
                  )}
                  {v.type && (
                    <Badge variant="outline" className="shrink-0 text-[0.65rem]">
                      {v.type}
                    </Badge>
                  )}
                  {v.official && (
                    <Badge variant="secondary" className="shrink-0 text-[0.65rem]">
                      Official
                    </Badge>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground text-sm">None.</p>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Ratings and languages</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 text-sm">
          <div className="flex flex-wrap gap-1.5">
            {detail.certifications.length ? (
              detail.certifications.map((c) => (
                <Badge key={`${c.country}:${c.seasonId ?? ""}`} variant="outline" className="font-mono text-[0.7rem]">
                  {c.country} {c.rating}
                </Badge>
              ))
            ) : (
              <span className="text-muted-foreground">No age ratings.</span>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {detail.translations.length ? (
              detail.translations.map((l) => (
                <Badge key={l} variant="secondary" className="font-mono text-[0.7rem]">
                  {l}
                </Badge>
              ))
            ) : (
              <span className="text-muted-foreground">No translations.</span>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
