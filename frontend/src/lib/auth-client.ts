import { isGuest } from '../runtime'
import { demoFetch } from '../api/demo'
import { createAuthClient } from "better-auth/react";

export const authClient = createAuthClient({
  fetchOptions: isGuest() ? { customFetchImpl: demoFetch } : {},
});

export const { signIn, signUp, signOut, useSession } = authClient;
