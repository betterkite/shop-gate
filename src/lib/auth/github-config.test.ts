import { expect, it } from 'vitest';
import { githubLogin } from './github-config';
it('requires a complete provider configuration and preserves administrator-provisioned accounts', () => {
  expect(githubLogin({})).toBeUndefined();
  expect(githubLogin({ SHOPGATE_GITHUB_CLIENT_ID: 'fixture' })).toBeUndefined();
  expect(
    githubLogin({ SHOPGATE_GITHUB_CLIENT_ID: 'fixture', SHOPGATE_GITHUB_CLIENT_SECRET: 'fixture' }),
  ).toMatchObject({ disableSignUp: true, disableImplicitSignUp: true });
});
