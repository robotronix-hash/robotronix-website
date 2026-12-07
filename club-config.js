/* =====================================================================
   ROBOTRONIX CLUB — DATABASE & DEPLOYMENT CONFIG
   For Vercel deployment (zero GitHub needed for uploads):
   1. Create a free project at https://supabase.com
   2. Run supabase-setup.sql in Supabase SQL Editor
   3. Create an Admin user in Supabase Authentication -> Users
   4. Paste your Project URL and Anon Public Key below, then deploy to Vercel!
   Leave blank ("") when running locally with `python3 server.py`.
   ===================================================================== */

export const CLUB_CONFIG = {
    supabaseUrl: "https://stqivcouownrjjplcqju.supabase.co",
    supabaseAnonKey: "sb_publishable_8folYDB5nBOYEcZBNrfAVg_tpua1jn2",
    storageBucket: "club-media"
};