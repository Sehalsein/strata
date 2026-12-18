/** Something the backoffice asked of the catalogue that can't be done, and why (an HTTP status for the API). */
export class CatalogueError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 503,
  ) {
    super(message);
  }
}
