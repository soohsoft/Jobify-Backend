// All routes, in one table. Each module exports `routes: RouteDef[]`.
import type { RouteDef } from '../http';
import { routes as health } from './health';
import { routes as categories } from './categories';
import { routes as companies } from './companies';
import { routes as auth } from './auth';
import { routes as jobs } from './jobs';
import { routes as postings } from './postings';
import { routes as uploads } from './uploads';
import { routes as alerts } from './alerts';
import { routes as notifications } from './notifications';
import { routes as subscription } from './subscription';
import { routes as credits } from './credits';
import { routes as assistant } from './assistant';
import { routes as discord } from './discord';

export const routes: RouteDef[] = [
  ...health,
  ...auth,
  ...categories,
  ...companies,
  ...jobs,
  ...postings,
  ...uploads,
  ...alerts,
  ...notifications,
  ...subscription,
  ...credits,
  ...assistant,
  ...discord,
];
