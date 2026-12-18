import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowRightLeft, LoaderCircle, Square } from "lucide-react";
import { toast } from "sonner";
import { api, errorMessage } from "@/lib/api";
import { queryClient, queryKeys } from "@/lib/query";
import type { AdoptionLeft } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";

const KINDS: { key: keyof AdoptionLeft["rows"]; one: string; many: string }[] = [
  { key: "progress", one: "watch progress", many: "watch progress" },
  { key: "myList", one: "My List title", many: "My List titles" },
  { key: "ratings", one: "rating", many: "ratings" },
  { key: "reminders", one: "reminder", many: "reminders" },
  { key: "hidden", one: "hidden from Continue Watching", many: "hidden from Continue Watching" },
  { key: "picks", one: "picked copy", many: "picked copies" },
  { key: "files", one: "library file", many: "library files" },
];

/**
 * Tracking saved before titles had catalogue ids (progress, My List, ratings, library files)
 * still names them by TMDB or AniList id. This moves it: each request brings a few titles
 * into the catalogue and moves their rows, and the card asks again until none is left.
 * Shown only while something is waiting; safe to stop and start again.
 */
export function AdoptionCard() {
  const left = useQuery({ queryKey: queryKeys.adoption, queryFn: api.adoption });
  const [run, setRun] = useState<{ from: number; titles: number; rows: number; gone: number } | null>(null);
  const [stoppedBy, setStoppedBy] = useState<string | null>(null);
  const stopping = useRef(false);
  const data = left.data;
  if (!data || (data.titles === 0 && !run)) return null;

  const moveAll = async () => {
    stopping.current = false;
    setStoppedBy(null);
    const totals = { from: data.titles, titles: 0, rows: 0, gone: 0 };
    setRun(totals);
    try {
      for (;;) {
        const answer = await api.runAdoption();
        totals.titles += answer.titles;
        totals.rows += answer.rows;
        totals.gone += answer.gone;
        setRun({ ...totals });
        queryClient.setQueryData(queryKeys.adoption, answer.left);
        if (answer.left.titles === 0) break;
        // Nothing moved this time: TMDB or AniList didn't answer, or TMDB's titles need a key.
        if (answer.titles === 0 && answer.gone === 0) {
          setStoppedBy(answer.stopped ?? (answer.left.tmdbTitles === answer.left.titles ? "The titles left are TMDB's: add a TMDB key to this household first." : "Nothing could be moved."));
          break;
        }
        if (stopping.current) break;
      }
      if (totals.titles || totals.gone) {
        toast.success(`Moved ${totals.rows} row${totals.rows === 1 ? "" : "s"} for ${totals.titles} title${totals.titles === 1 ? "" : "s"}${totals.gone ? `; ${totals.gone} named titles no longer listed and were removed` : ""}`);
      }
    } catch (err) {
      setStoppedBy(errorMessage(err));
    } finally {
      setRun(null);
      await Promise.all([queryClient.invalidateQueries({ queryKey: queryKeys.adoption }), queryClient.invalidateQueries({ queryKey: queryKeys.status })]);
    }
  };

  const counts = KINDS.filter((k) => data.rows[k.key] > 0).map((k) => `${data.rows[k.key]} ${data.rows[k.key] === 1 ? k.one : k.many}`);
  const done = run ? run.from - data.titles : 0;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Tracking from before catalogue ids</CardTitle>
        <CardDescription>
          Saved before titles had catalogue ids, so it still names them by TMDB or AniList id. Moving brings each title into the catalogue (with a household's TMDB key) and moves its rows
          over. You can stop and carry on later.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm">
          {data.titles} title{data.titles === 1 ? "" : "s"} waiting{counts.length ? `: ${counts.join(", ")}` : ""}.
        </p>
        {run && (
          <div className="flex max-w-md items-center gap-3">
            <Progress value={run.from ? (done / run.from) * 100 : undefined} aria-label="Moving tracking" />
            <span className="text-muted-foreground shrink-0 font-mono text-xs">
              {done}/{run.from}
            </span>
          </div>
        )}
        {stoppedBy && <p className="text-destructive text-sm break-words">{stoppedBy}</p>}
      </CardContent>
      <CardFooter className="gap-2">
        <Button size="sm" onClick={() => void moveAll()} disabled={!!run || data.titles === 0}>
          {run ? <LoaderCircle className="animate-spin" /> : <ArrowRightLeft />}
          {run ? "Moving…" : "Move them now"}
        </Button>
        {run && (
          <Button size="sm" variant="outline" onClick={() => (stopping.current = true)}>
            <Square />
            Stop
          </Button>
        )}
      </CardFooter>
    </Card>
  );
}
