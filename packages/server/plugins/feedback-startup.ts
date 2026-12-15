import { definePlugin } from "nitro";
import { sendFeedback } from "../services/feedback.service.ts";

export default definePlugin(() => {
  void sendFeedback("/feedbacks?page=1&pageSize=1").catch(() => {});
});
