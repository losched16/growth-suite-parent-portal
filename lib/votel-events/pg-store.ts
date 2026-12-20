// Postgres binding for EventStore, bound to the app's pool. Implementation: pg-store-impl.ts.
import { query, withTransaction } from '@/lib/db';
import type { EventStore } from './store';
import { createPgEventStore, type DbLike } from './pg-store-impl';

export const pgEventStore: EventStore = createPgEventStore({ query, withTransaction } as unknown as DbLike);
