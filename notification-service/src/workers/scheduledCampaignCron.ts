import { CampaignRepository } from '../repositories/campaignRepository';
import { runCampaignDispatch } from '../controllers/campaignController';

export function startScheduledCampaignCron() {
  console.log('⏰ [CRON WORKER] Starting Scheduled Campaign Automated Dispatch Cron...');

  const processScheduledCampaigns = async () => {
    try {
      // Concurrency safe: SELECT ... FOR UPDATE SKIP LOCKED claims campaigns atomically
      const dueCampaigns = await CampaignRepository.claimDueScheduledCampaigns();
      if (!dueCampaigns || dueCampaigns.length === 0) return;

      console.log(`⏰ [CRON WORKER] Processing ${dueCampaigns.length} scheduled campaign(s)...`);

      for (const campaign of dueCampaigns) {
        console.log(`🚀 [CRON WORKER] Dispatching scheduled campaign "${campaign.title}" (${campaign.id})`);
        // runCampaignDispatch owns the status transitions ('sending' -> 'sent'|'failed'),
        // the delivery ledger and the per-transport summary, so the cron no longer
        // marks a campaign 'sent' before anything was actually delivered.
        await runCampaignDispatch(campaign.id);
      }
    } catch (err: any) {
      console.error('[CRON WORKER] Error processing scheduled campaigns:', err.message);
    }
  };

  // Run on startup then check every 15 seconds
  processScheduledCampaigns();
  setInterval(processScheduledCampaigns, 15000);
}