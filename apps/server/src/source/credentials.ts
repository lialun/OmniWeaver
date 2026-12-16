import {
  CollectionError,
  type EngineOptions,
} from '@omniweaver/collector-engine';
import {
  SdkError,
  type CollectorCapabilityOptions,
} from '@omniweaver/collector-sdk/host';
import type { AuthService } from '../auth/service.ts';
import type { AuthStore } from '../persistence/auth-store.ts';
import type { SecretStore } from '../persistence/secrets.ts';

// Check the saved binding before running code, then recheck application
// admission for each credential read, including requests during a long run.
export async function sourceCredentials(
  source: Parameters<EngineOptions['capabilities']>[0],
  options: {
    accountsEnabled: () => boolean;
    authStore: Pick<AuthStore, 'getConnection'>;
    authService: Pick<AuthService, 'resolveCredential'>;
    secretStore: Pick<SecretStore, 'get'>;
  },
): Promise<NonNullable<CollectorCapabilityOptions['secrets']>> {
  const { accountsEnabled, authStore, secretStore } = options;
  if (source.auth) {
    if (!accountsEnabled()) throw new CollectionError('APPLICATION_DISABLED');
    if (!source.auth.connectionId)
      throw new CollectionError('AUTH_CONNECTION_REQUIRED');
    const connection = await authStore.getConnection(source.auth.connectionId);
    if (!connection) throw new CollectionError('AUTH_NOT_FOUND');
    if (connection.driverKey !== source.auth.driverKey)
      throw new CollectionError('AUTH_DRIVER_MISMATCH');
  }
  return async (name, destination, lookup) => {
    let managed: string | undefined;
    if (source.auth?.connectionId) {
      if (!accountsEnabled()) throw new CollectionError('APPLICATION_DISABLED');
      try {
        managed = await options.authService.resolveCredential(
          source.auth.connectionId,
          name,
          destination,
          lookup?.format,
        );
      } catch (error) {
        if (
          error instanceof CollectionError &&
          error.code === 'SECRET_NOT_FOUND'
        ) {
          if (lookup?.optional) return undefined;
          throw new SdkError('SOURCE_AUTH_REQUIRED');
        }
        throw error;
      }
    }
    return (
      managed ??
      (source.id ? secretStore.get(source.id, name, destination) : undefined)
    );
  };
}
