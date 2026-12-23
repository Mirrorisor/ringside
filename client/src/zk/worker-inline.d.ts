// Vite's `?worker&inline` import: a constructor for a worker whose code is part of the page's own bundle.
declare module "*?worker&inline" {
  const InlineWorker: new () => Worker;
  export default InlineWorker;
}
