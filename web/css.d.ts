/** Browser CSS modules are resolved by the protected console bundler. */
declare module '*.css' { const classes: Record<string, string>; export default classes }
