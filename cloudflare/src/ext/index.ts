import * as googleKey from '../generated/google-cup.ts';
import { createHandler } from './handler.ts';

export const handle = createHandler(googleKey);
