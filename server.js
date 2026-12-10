const http = require("http");
const { Server } = require("socket.io");
const app = require("./app");
const connectDB = require("./src/config/db");
const initSocket = require("./src/services/socket/socket.server");
const { PORT, NODE_ENV } = require("./src/config/env");
const {
  initFollowUpScheduler,
} = require("./src/utils/scheduler/followUpScheduler");
const { initDbBackupScheduler } = require("./src/utils/scheduler/dbBackupScheduler");
const { startAutomationRunner } = require("./src/services/followup/followUpAutomation.service");
const {
  startDeliveryStaffReminderRunner,
} = require("./src/services/delivery/deliveryStaffReminder.service");

const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: true, // allow all origins (reflects request Origin header)
    credentials: true,
  },
});

initSocket(io);

const { attachConversationRelay } = require("./src/services/twilio/conversationRelay.server");
attachConversationRelay(server);

connectDB().then(async () => {
  try {
    const { markStaleJobsFailed } = require('./src/services/leadImportJob.service')
    await markStaleJobsFailed()
  } catch (e) {
    console.warn('[LeadImportJob] stale job cleanup skipped:', e.message)
  }
  await initFollowUpScheduler(); // pending followups schedule
  initDbBackupScheduler();
  startAutomationRunner();
  startDeliveryStaffReminderRunner();
  require("./src/services/twilio/outboundCall.service").startOutboundRunner();

  const customerPresence = require("./src/services/socket/customerPresence.service");
  await customerPresence.resetAllPresenceOnStartup();

  server.listen(PORT, () => {
    console.log(`[Server] Running on port ${PORT} (${NODE_ENV})`);
    console.log(`[Socket] /chat and /admin namespaces ready`);
  });
});
