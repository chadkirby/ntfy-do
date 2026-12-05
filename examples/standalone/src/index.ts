import { NtfyTopic, createNtfyWorker, createStaticAuth, type NtfyEnv } from "ntfy-do";

interface ProjectEnv extends NtfyEnv {
  NTFY_PUBLISH_TOKEN: string;
  NTFY_READ_TOKEN: string;
}

export { NtfyTopic };

export default createNtfyWorker<ProjectEnv>({
  authorize: (ctx) =>
    createStaticAuth<ProjectEnv>({
      tokens: [
        { token: ctx.env.NTFY_PUBLISH_TOKEN, access: "write-only" },
        { token: ctx.env.NTFY_READ_TOKEN, access: "read-only" },
      ],
    })(ctx),
});
