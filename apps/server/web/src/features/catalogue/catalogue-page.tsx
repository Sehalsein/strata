import { usePath } from "@/lib/router";
import { CatalogueSearch } from "./catalogue-search";
import { TitleEditor } from "./title-editor";

/** /backoffice/catalogue finds titles; /backoffice/catalogue/:id changes one. */
export default function CataloguePage() {
  const path = usePath();
  const id = /^\/backoffice\/catalogue\/([0-9a-f-]{36})\/?$/i.exec(path)?.[1];
  return id ? <TitleEditor key={id} id={id} /> : <CatalogueSearch />;
}
