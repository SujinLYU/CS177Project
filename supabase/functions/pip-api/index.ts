import { createPipHandler, createSupabaseRpc } from '../_shared/pip-handler.mjs';
import { createGoogleIdTokenVerifier } from '../_shared/google-id-token.mjs';
import { analyzeWithAI } from '../../../extension/lib/ai-analysis.mjs';
import { transcribeAudio, validateAudio } from '../../../desktop/transcription.mjs';

// These two credentials are injected by Supabase itself. OpenAI credentials are
// read from Vault after authorization; no .env file or custom key env is used.
const rpc = createSupabaseRpc({
  projectUrl: Deno.env.get('SUPABASE_URL')!,
  serviceRoleKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
});
const verifyGoogleIdToken = createGoogleIdTokenVerifier();
Deno.serve(createPipHandler({ rpc, analyze: analyzeWithAI, transcribe: transcribeAudio, validateAudio, verifyGoogleIdToken }));
