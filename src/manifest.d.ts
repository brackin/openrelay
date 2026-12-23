// The build writes the public manifest after type checking. Only the signed-in API adds policy.
declare module '*/openrelay-release.json' {
  type Release = import('zod/v4').infer<typeof import('./status-schemas').ClientRelease>;
  const manifest: Omit<Release, 'self_update'>;
  export default manifest;
}
