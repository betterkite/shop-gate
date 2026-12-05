// Existing accounts explicitly link a GitHub identity after signing in.
export function githubLogin(env: Readonly<Record<string, string | undefined>> = process.env) {
  const clientId = env.SHOPGATE_GITHUB_CLIENT_ID?.trim(),
    clientSecret = env.SHOPGATE_GITHUB_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return undefined;
  return { clientId, clientSecret, disableSignUp: true, disableImplicitSignUp: true };
}
