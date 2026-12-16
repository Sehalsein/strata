import { useRef, useState, type MouseEvent } from "react";
import { Check, Crosshair, EyeOff, ImageUp, LoaderCircle, Trash2, Undo2, X } from "lucide-react";
import { toast } from "sonner";
import { api, errorMessage } from "@/lib/api";
import { formatBytes } from "@/lib/format";
import { queryClient, queryKeys, useApiMutation } from "@/lib/query";
import type { ArtworkSlot, ArtworkSlotInfo, CatalogueDetail, CatalogueImage, ImageKind } from "@/lib/types";
import { cn } from "@/lib/utils";
import { EmptyState, InlineError, KeyValue, KeyValueList } from "@/components/page";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { aspectOf, CHECKER, focusPosition, IMAGE_KIND_LABEL } from "./shared";

const MAX_UPLOAD = 25 * 1024 * 1024;
const UPLOAD_KINDS = ["poster", "backdrop", "logo", "banner"] as const;
type UploadKind = (typeof UPLOAD_KINDS)[number];

/** The gallery's sections, in order. */
const SECTIONS: { key: string; label: string; kinds: ImageKind[]; season?: boolean; cols: string }[] = [
  { key: "poster", label: "Posters", kinds: ["poster"], cols: "grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8" },
  { key: "backdrop", label: "Backdrops", kinds: ["backdrop"], cols: "grid-cols-2 md:grid-cols-3 lg:grid-cols-4" },
  { key: "logo", label: "Logos", kinds: ["logo"], cols: "grid-cols-2 md:grid-cols-3 lg:grid-cols-4" },
  { key: "banner", label: "Banners", kinds: ["banner"], cols: "grid-cols-1 md:grid-cols-2" },
  { key: "season", label: "Season posters", kinds: ["poster"], season: true, cols: "grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8" },
];

/** Where in the apps each picture shows, and every picture the title has, to choose from. */
export function ArtworkTab({ detail }: { detail: CatalogueDetail }) {
  const id = detail.title.id;
  const [choosing, setChoosing] = useState<ArtworkSlotInfo | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [uploading, setUploading] = useState(false);
  const byId = new Map(detail.images.map((i) => [i.id, i]));
  const opened = open ? byId.get(open) : undefined;

  const pick = useApiMutation(({ slot, imageId }: { slot: ArtworkSlot; imageId: string | null }) => api.catalogue.pick(id, slot, imageId), {
    success: (_, v) => (v.imageId ? `${labelOf(detail, v.slot)} chosen` : `${labelOf(detail, v.slot)} back to the best fit`),
    invalidate: [queryKeys.catalogueTitle(id), queryKeys.catalogueAll],
  });

  /** The slots a picture fills now, chosen or as the best fit. */
  const usedIn = (image: CatalogueImage) => detail.artwork.filter((a) => (a.picked ?? a.auto) === image.id);
  const visible = detail.images.filter((i) => showHidden || !i.hidden);
  const hiddenCount = detail.images.filter((i) => i.hidden).length;

  return (
    <div className="flex flex-col gap-6">
      <StorageNote storage={detail.storage} />

      <Card>
        <CardHeader>
          <CardTitle>Where it shows</CardTitle>
          <CardDescription>
            Each place takes its own shape. Without a choice the best fit is used: the right kind and shape, words or none as the place wants, sharp enough, then the most liked on TMDB.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid items-start gap-4 sm:grid-cols-2 lg:grid-cols-[2fr_2fr_3fr_3fr_3fr]">
          {detail.artwork.map((slot) => (
            <SlotCard key={slot.slot} slot={slot} image={byId.get(slot.picked ?? slot.auto ?? "")} choosing={choosing?.slot === slot.slot} onChoose={() => setChoosing(choosing?.slot === slot.slot ? null : slot)} onReset={() => pick.mutate({ slot: slot.slot, imageId: null })} busy={pick.isPending && pick.variables?.slot === slot.slot} />
          ))}
        </CardContent>
      </Card>

      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold">
            Pictures <span className="text-muted-foreground text-sm font-normal">{detail.images.length}{detail.stills ? `, and ${detail.stills} episode stills` : ""}</span>
          </h2>
          <div className="flex flex-wrap items-center gap-3">
            {hiddenCount > 0 && (
              <label className="flex items-center gap-2 text-sm">
                <Switch checked={showHidden} onCheckedChange={setShowHidden} /> Show hidden ({hiddenCount})
              </label>
            )}
            <Button variant="outline" onClick={() => setUploading(true)}>
              <ImageUp /> Upload
            </Button>
          </div>
        </div>

        {choosing && (
          <Alert className="border-primary/50 bg-primary/5 sticky top-2 z-10 backdrop-blur">
            <Crosshair />
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>
                Choose the <strong>{choosing.label.toLowerCase()}</strong>: click a {choosing.kinds.join(" or ")} below.
              </span>
              <Button size="sm" variant="ghost" onClick={() => setChoosing(null)}>
                <X /> Cancel
              </Button>
            </AlertDescription>
          </Alert>
        )}

        {detail.images.length === 0 && <EmptyState icon={ImageUp} title="No pictures yet" description="Upload a poster, backdrop or logo for it." />}

        {SECTIONS.map((section) => {
          const items = visible.filter((i) => section.kinds.includes(i.kind) && !!section.season === (i.seasonId !== null));
          if (!items.length) return null;
          const dimmed = choosing && (section.season || !choosing.kinds.some((k) => section.kinds.includes(k)));
          return (
            <section key={section.key} className={cn("flex flex-col gap-2 transition-opacity", dimmed && "pointer-events-none opacity-30")} aria-label={section.label}>
              <h3 className="text-muted-foreground text-sm font-medium">
                {section.label} <span className="font-normal">{items.length}</span>
              </h3>
              <div className={cn("grid gap-3", section.cols)}>
                {items.map((image) => (
                  <Tile
                    key={image.id}
                    image={image}
                    used={usedIn(image)}
                    onClick={() => {
                      if (choosing && !section.season) {
                        pick.mutate({ slot: choosing.slot, imageId: image.id }, { onSuccess: () => setChoosing(null) });
                      } else setOpen(image.id);
                    }}
                  />
                ))}
              </div>
            </section>
          );
        })}
      </div>

      <ImageSheet titleId={id} image={opened} detail={detail} onClose={() => setOpen(null)} onPick={(slot, imageId) => pick.mutate({ slot, imageId })} />
      <UploadDialog titleId={id} open={uploading} onOpenChange={setUploading} />
    </div>
  );
}

const labelOf = (detail: CatalogueDetail, slot: ArtworkSlot) => detail.artwork.find((a) => a.slot === slot)?.label ?? slot;

function StorageNote({ storage }: { storage: CatalogueDetail["storage"] }) {
  const text =
    storage === "folder"
      ? "This server keeps copies of the pictures it shows in its data folder, so they load from here. Others are copied the first time an app asks for them."
      : storage === "r2"
        ? "This server keeps copies of the pictures it shows in its storage bucket. Others are copied the first time an app asks for them."
        : storage === "memory"
          ? "Copies are kept in memory (tests)."
          : "This server has nowhere to keep pictures, so they load from TMDB and AniList. Uploads need storage: add an R2 bucket to the deploy.";
  return <p className="text-muted-foreground text-sm">{text}</p>;
}

/** What's wrong with a picture where it shows, if anything. */
function fitWarnings(slot: ArtworkSlotInfo, image: CatalogueImage): string[] {
  const out: string[] = [];
  if (image.width && image.width < slot.minWidth) out.push(`Small here: ${image.width}px wide, ${slot.minWidth}px looks sharp`);
  if (slot.aspect && image.width && image.height && Math.abs(image.width / image.height - slot.aspect) / slot.aspect > 0.08) out.push("A different shape: it's cropped around its focus point");
  if (slot.text === "avoid" && image.language) out.push("Has words in it, under the name or logo");
  if (slot.text === "prefer" && !image.language && image.source !== "upload") out.push("No name in it");
  return out;
}

function SlotFrame({ slot, image, className }: { slot: ArtworkSlotInfo; image?: CatalogueImage; className?: string }) {
  const logo = slot.slot === "logo";
  return (
    <div
      className={cn("bg-muted relative w-full overflow-hidden rounded-md border", logo && "bg-gradient-to-br from-zinc-700 to-zinc-900", className)}
      style={{ aspectRatio: slot.aspect ?? 16 / 9 }}
    >
      {image ? (
        <img src={image.url} alt="" loading="lazy" className={cn("size-full", logo ? "object-contain p-[12%]" : "object-cover")} style={logo ? undefined : { objectPosition: focusPosition(image) }} />
      ) : (
        <span className="text-muted-foreground flex size-full items-center justify-center p-2 text-center text-xs">{logo ? "None: the apps write the name" : "None"}</span>
      )}
    </div>
  );
}

function SlotCard({ slot, image, choosing, onChoose, onReset, busy }: { slot: ArtworkSlotInfo; image?: CatalogueImage; choosing: boolean; onChoose: () => void; onReset: () => void; busy: boolean }) {
  const warnings = image ? fitWarnings(slot, image) : [];
  const portrait = (slot.aspect ?? 1) < 1;
  return (
    <div className={cn("flex flex-col gap-2 rounded-lg border p-3", choosing && "border-primary ring-primary/30 ring-2")}>
      <div className={cn(portrait && "mx-auto w-1/2 sm:w-2/3 lg:w-full")}>
        <SlotFrame slot={slot} image={image} />
      </div>
      <div className="flex items-center gap-1.5">
        <span className="text-sm font-medium">{slot.label}</span>
        {slot.picked ? (
          <Badge variant="accent" className="text-[0.65rem]">
            Chosen
          </Badge>
        ) : slot.auto ? (
          <Badge variant="secondary" className="text-[0.65rem]">
            Best fit
          </Badge>
        ) : null}
      </div>
      <p className="text-muted-foreground text-xs">{slot.description}</p>
      {warnings.length > 0 && (
        <ul className="text-warn flex list-disc flex-col gap-0.5 pl-4 text-xs">
          {warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-1.5 pt-1">
        <Button size="sm" variant={choosing ? "default" : "outline"} onClick={onChoose}>
          {choosing ? "Choosing…" : "Choose"}
        </Button>
        {slot.picked && (
          <Button size="sm" variant="ghost" onClick={onReset} disabled={busy} title="Go back to the best fit">
            {busy ? <LoaderCircle className="animate-spin" /> : <Undo2 />} Best fit
          </Button>
        )}
      </div>
    </div>
  );
}

function Tile({ image, used, onClick }: { image: CatalogueImage; used: ArtworkSlotInfo[]; onClick: () => void }) {
  const logo = image.kind === "logo";
  const stored = image.copies.filter((c) => c.stored).length;
  return (
    <button type="button" onClick={onClick} className="group flex min-w-0 flex-col gap-1 text-left focus-visible:outline-2 focus-visible:outline-offset-2" aria-label={`${IMAGE_KIND_LABEL[image.kind]}${image.width ? ` ${image.width}×${image.height}` : ""}${image.language ? `, ${image.language}` : ""}`}>
      <div className={cn("bg-muted relative w-full overflow-hidden rounded-md border", logo && CHECKER, image.hidden && "opacity-40")} style={{ aspectRatio: logo ? 16 / 9 : aspectOf(image) }}>
        <img src={image.url} alt="" loading="lazy" className={cn("size-full transition-transform group-hover:scale-[1.03]", logo ? "object-contain p-3" : "object-cover")} />
        <div className="absolute top-1 left-1 flex flex-wrap gap-1">
          {image.language && <Badge className="bg-black/70 px-1 py-0 font-mono text-[0.6rem] text-white uppercase">{image.language}</Badge>}
          {image.source === "upload" && <Badge className="bg-black/70 px-1 py-0 text-[0.6rem] text-white">Uploaded</Badge>}
          {image.hidden && (
            <Badge className="bg-black/70 px-1 py-0 text-[0.6rem] text-white">
              <EyeOff className="size-2.5" /> Hidden
            </Badge>
          )}
        </div>
        {image.focusX !== null && image.focusY !== null && !logo && (
          <span className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-black/40 shadow" style={{ left: `${image.focusX * 100}%`, top: `${image.focusY * 100}%` }} aria-hidden="true" />
        )}
      </div>
      <div className="text-muted-foreground flex min-w-0 items-center gap-1 font-mono text-[0.65rem]">
        <span className="truncate">
          {image.seasonNumber !== null ? `S${image.seasonNumber} · ` : ""}
          {image.width ? `${image.width}×${image.height}` : "size unknown"}
        </span>
        {stored > 0 && (
          <span title={`${stored} cop${stored === 1 ? "y" : "ies"} kept on this server`} className="text-ok ml-auto">
            ●
          </span>
        )}
      </div>
      {used.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {used.map((s) => (
            <Badge key={s.slot} variant={s.picked ? "accent" : "secondary"} className="px-1 py-0 text-[0.6rem]">
              {s.label}
            </Badge>
          ))}
        </div>
      )}
    </button>
  );
}

/** One picture: what's known of it, where it crops, and what it's used for. */
function ImageSheet({ titleId, image, detail, onClose, onPick }: { titleId: string; image?: CatalogueImage; detail: CatalogueDetail; onClose: () => void; onPick: (slot: ArtworkSlot, imageId: string | null) => void }) {
  return (
    <Sheet open={!!image} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        {image && <ImageDetail key={image.id} titleId={titleId} image={image} detail={detail} onClose={onClose} onPick={onPick} />}
      </SheetContent>
    </Sheet>
  );
}

function ImageDetail({ titleId, image, detail, onClose, onPick }: { titleId: string; image: CatalogueImage; detail: CatalogueDetail; onClose: () => void; onPick: (slot: ArtworkSlot, imageId: string | null) => void }) {
  const [focus, setFocus] = useState({ x: image.focusX, y: image.focusY });
  const [language, setLanguage] = useState(image.language ?? "");
  const logo = image.kind === "logo";
  const shown = { ...image, focusX: focus.x, focusY: focus.y };

  const update = useApiMutation((patch: { focusX?: number | null; focusY?: number | null; hidden?: boolean; language?: string | null }) => api.catalogue.updateImage(image.id, patch), {
    invalidate: [queryKeys.catalogueTitle(titleId)],
  });
  const remove = useApiMutation(() => api.catalogue.removeImage(image.id), {
    success: "Picture removed",
    onSuccess: onClose,
    invalidate: [queryKeys.catalogueTitle(titleId), queryKeys.catalogueAll],
  });

  const setFocusAt = (e: MouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const y = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
    const next = { x: Math.round(x * 1000) / 1000, y: Math.round(y * 1000) / 1000 };
    setFocus(next);
    update.mutate({ focusX: next.x, focusY: next.y });
  };

  const slots = image.seasonId ? [] : detail.artwork.filter((a) => a.kinds.includes(image.kind));
  const source = image.source === "tmdb" ? `https://image.tmdb.org/t/p/original${image.sourceRef}` : /^https:\/\//.test(image.sourceRef) ? image.sourceRef : null;

  return (
    <>
      <SheetHeader className="pb-0">
        <SheetTitle>
          {IMAGE_KIND_LABEL[image.kind]}
          {image.seasonNumber !== null && ` · season ${image.seasonNumber}`}
        </SheetTitle>
        <SheetDescription>{logo ? "Logos are shown whole, over a cover." : "Click the picture where it should stay in view when it's cropped to another shape."}</SheetDescription>
      </SheetHeader>

      <div className="flex flex-col gap-5 px-4 pb-6">
        <div
          className={cn("relative overflow-hidden rounded-md border", logo ? CHECKER : "cursor-crosshair")}
          style={{ aspectRatio: logo ? 16 / 9 : aspectOf(image) }}
          onClick={logo ? undefined : setFocusAt}
          role={logo ? undefined : "button"}
          aria-label={logo ? undefined : "Set the focus point"}
        >
          <img src={image.largeUrl} alt="" className={cn("size-full", logo ? "object-contain p-6" : "object-cover")} />
          {!logo && focus.x !== null && focus.y !== null && (
            <span className="pointer-events-none absolute size-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-black/30 shadow-lg" style={{ left: `${focus.x * 100}%`, top: `${focus.y * 100}%` }} aria-hidden="true" />
          )}
        </div>

        {!logo && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <Label>How it crops</Label>
              {focus.x !== null && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setFocus({ x: null, y: null });
                    update.mutate({ focusX: null, focusY: null });
                  }}
                >
                  <Undo2 /> Middle
                </Button>
              )}
            </div>
            <div className="grid grid-cols-[2fr_5fr] items-end gap-3">
              {[2 / 3, 16 / 9].map((aspect) => (
                <div key={aspect} className="flex flex-col gap-1">
                  <div className="bg-muted overflow-hidden rounded border" style={{ aspectRatio: aspect }}>
                    <img src={image.url} alt="" className="size-full object-cover" style={{ objectPosition: focusPosition(shown) }} />
                  </div>
                  <span className="text-muted-foreground text-center text-xs">{aspect < 1 ? "Portrait" : "Landscape"}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {slots.length > 0 && (
          <div className="flex flex-col gap-2">
            <Label>Use it as</Label>
            <div className="flex flex-wrap gap-2">
              {slots.map((slot) => {
                const chosen = slot.picked === image.id;
                const auto = !slot.picked && slot.auto === image.id;
                return (
                  <Button key={slot.slot} size="sm" variant={chosen ? "default" : "outline"} disabled={image.hidden && !chosen} onClick={() => onPick(slot.slot, chosen ? null : image.id)} title={chosen ? "Chosen: click to go back to the best fit" : auto ? "It's the best fit here already; choose it to keep it" : undefined}>
                    {chosen && <Check />}
                    {slot.label}
                    {auto && <span className="text-muted-foreground text-[0.65rem]">best fit</span>}
                  </Button>
                );
              })}
            </div>
          </div>
        )}

        <KeyValueList>
          <KeyValue k="Size" mono>
            {image.width ? `${image.width} × ${image.height}` : "Not known yet"}
          </KeyValue>
          <KeyValue k="From">
            {image.source === "upload" ? "Uploaded here" : image.source === "tmdb" ? "TMDB" : image.source === "anilist" ? "AniList" : "The web"}
            {source && (
              <>
                {" · "}
                <a href={source} target="_blank" rel="noreferrer" className="underline">
                  original
                </a>
              </>
            )}
          </KeyValue>
          {image.voteCount ? (
            <KeyValue k="Votes" mono>
              {image.voteAverage?.toFixed(1)} ({image.voteCount})
            </KeyValue>
          ) : null}
          <KeyValue k="Kept here">
            {image.copies.length === 0 ? (
              <span className="text-muted-foreground">No copies yet</span>
            ) : (
              <span className="flex flex-wrap gap-1">
                {image.copies.map((c) => (
                  <Badge key={c.size} variant={c.stored ? "success" : c.error ? "warning" : "secondary"} className="font-mono text-[0.65rem]" title={c.error ?? undefined}>
                    {c.size}
                    {c.stored ? (c.bytes ? ` ${formatBytes(c.bytes)}` : "") : c.error ? " failed" : " waiting"}
                  </Badge>
                ))}
              </span>
            )}
          </KeyValue>
        </KeyValueList>

        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const v = language.trim().toLowerCase();
            if (v && !/^[a-z]{2}$/.test(v)) {
              toast.error("Use a two-letter language code, like en or ja.");
              return;
            }
            update.mutate({ language: v || null }, { onSuccess: () => toast.success(v ? `Marked as having ${v} words` : "Marked as having no words") });
          }}
        >
          <Label htmlFor="image-language">Words in it</Label>
          <div className="flex gap-2">
            <Input id="image-language" value={language} onChange={(e) => setLanguage(e.target.value)} placeholder="None" maxLength={2} className="w-24 font-mono" />
            <Button type="submit" variant="outline" disabled={language.trim().toLowerCase() === (image.language ?? "")}>
              Save
            </Button>
          </div>
          <p className="text-muted-foreground text-xs">The language of any title or words in the picture, or empty for none. Covers avoid words; posters and cards want them in the viewer's language.</p>
        </form>

        <label className="flex items-center justify-between gap-3 rounded-md border p-3 text-sm">
          <span>
            <span className="block font-medium">Hide it</span>
            <span className="text-muted-foreground text-xs">Never shown or chosen. A refresh doesn't bring it back.</span>
          </span>
          <Switch checked={image.hidden} onCheckedChange={(hidden) => update.mutate({ hidden })} />
        </label>

        {image.source === "upload" && (
          <Button variant="outline" className="text-destructive self-start" onClick={() => remove.mutate()} disabled={remove.isPending}>
            {remove.isPending ? <LoaderCircle className="animate-spin" /> : <Trash2 />} Remove picture
          </Button>
        )}
      </div>
    </>
  );
}

function UploadDialog({ titleId, open, onOpenChange }: { titleId: string; open: boolean; onOpenChange: (open: boolean) => void }) {
  const [kind, setKind] = useState<UploadKind>("poster");
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const choose = (f: File | null) => {
    if (preview) URL.revokeObjectURL(preview);
    setError(null);
    if (f && f.size > MAX_UPLOAD) {
      setError(`That's ${formatBytes(f.size)}: pictures can be up to ${formatBytes(MAX_UPLOAD)}.`);
      f = null;
    }
    setFile(f);
    setPreview(f ? URL.createObjectURL(f) : null);
  };

  const close = (o: boolean) => {
    if (!o) {
      choose(null);
      if (input.current) input.current.value = "";
    }
    onOpenChange(o);
  };

  const save = async () => {
    if (!file) return;
    setSaving(true);
    setError(null);
    try {
      const made = await api.catalogue.upload(titleId, kind, file);
      toast.success(`Uploaded a ${made.width}×${made.height} ${kind}`);
      await queryClient.invalidateQueries({ queryKey: queryKeys.catalogueTitle(titleId) });
      close(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Upload a picture</DialogTitle>
          <DialogDescription>PNG, JPEG or WebP, up to 25 MB. It's kept on this server and can be chosen for any place its kind fits.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <ToggleGroup type="single" variant="outline" value={kind} onValueChange={(v) => v && setKind(v as UploadKind)} aria-label="Kind" className="self-start">
            {UPLOAD_KINDS.map((k) => (
              <ToggleGroupItem key={k} value={k} className="px-3">
                {IMAGE_KIND_LABEL[k]}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <Input ref={input} type="file" accept="image/png,image/jpeg,image/webp" aria-label="Picture" onChange={(e) => choose(e.target.files?.[0] ?? null)} />
          {preview && (
            <div className={cn("mx-auto max-h-72 overflow-hidden rounded-md border", kind === "logo" && CHECKER)}>
              <img src={preview} alt="" className="max-h-72 object-contain" />
            </div>
          )}
          <InlineError error={error} />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button onClick={() => void save()} disabled={!file || saving}>
            {saving && <LoaderCircle className="animate-spin" />}
            Upload
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
