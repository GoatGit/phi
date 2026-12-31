import { importPKCS8, SignJWT } from "jose";

export interface ProviderEnv {
  APNS_TEAM_ID?: string;
  APNS_KEY_ID?: string;
  APNS_PRIVATE_KEY?: string;
  APNS_SANDBOX?: string;
  FCM_PROJECT_ID?: string;
  FCM_CLIENT_EMAIL?: string;
  FCM_PRIVATE_KEY?: string;
}

type Cached = { key: string; expires: number; token: string };
let apple: Cached | undefined;
let google: Cached | undefined;
const googleEndpoint = "https://oauth2.googleapis.com/token";
const scope = "https://www.googleapis.com/auth/firebase.messaging";
const topic = "dev.usephi.mobile";
const notification = { title: "PHI", body: "打开 PHI 查看更新" };

export function configured(env: ProviderEnv, ios: boolean) {
  return ios
    ? !!(env.APNS_PRIVATE_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID)
    : !!(env.FCM_PRIVATE_KEY && env.FCM_CLIENT_EMAIL && env.FCM_PROJECT_ID);
}

async function tokenFor(env: ProviderEnv, ios: boolean, now: number) {
  const identity = ios
    ? [env.APNS_TEAM_ID, env.APNS_KEY_ID]
    : [env.FCM_CLIENT_EMAIL, env.FCM_PROJECT_ID];
  const key = JSON.stringify(identity);
  const cached = ios ? apple : google;
  if (cached && cached.key === key && cached.expires > now) return cached.token;
  if (ios) {
    const secret = await importPKCS8(
      env.APNS_PRIVATE_KEY!.replace(/\\n/g, "\n"),
      "ES256",
    );
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "ES256", kid: env.APNS_KEY_ID })
      .setIssuer(env.APNS_TEAM_ID!)
      .setIssuedAt(now)
      .sign(secret);
    apple = { key, token, expires: now + 2700 };
    return token;
  }
  const secret = await importPKCS8(
    env.FCM_PRIVATE_KEY!.replace(/\\n/g, "\n"),
    "RS256",
  );
  const assertion = await new SignJWT({ scope })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(env.FCM_CLIENT_EMAIL!)
    .setIssuedAt(now)
    .setExpirationTime(now + 3300)
    .setAudience(googleEndpoint)
    .sign(secret);
  const response = await fetch(googleEndpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  if (!response.ok) throw Error("fcm-auth");
  const { access_token, expires_in } = (await response.json()) as {
    access_token: string;
    expires_in: number;
  };
  if (
    typeof access_token !== "string" ||
    !access_token ||
    !Number.isFinite(expires_in)
  )
    throw Error("fcm-auth");
  google = {
    key,
    token: access_token,
    expires: now + Math.min(expires_in - 60, 3300),
  };
  return access_token;
}

// No message content, peer ID, device name, workspace, task ID, or routing hint goes to the provider.
export async function deliverNative(
  env: ProviderEnv,
  platform: "ios" | "android",
  device: string,
  wakeId: string,
) {
  const ios = platform === "ios";
  if (!configured(env, ios)) return "push_provider_not_configured";
  if (ios && !/^[0-9a-f]{32,256}$/i.test(device)) return "invalid_apns_token";
  if (!ios && !/^[a-z0-9-]+$/.test(env.FCM_PROJECT_ID!))
    return "invalid_fcm_project";
  const url = ios
    ? "https://" +
      (env.APNS_SANDBOX === "true"
        ? "api.sandbox.push.apple.com"
        : "api.push.apple.com") +
      "/3/device/" +
      device
    : "https://fcm.googleapis.com/v1/projects/" +
      env.FCM_PROJECT_ID +
      "/messages:send";
  try {
    const token = await tokenFor(env, ios, Math.floor(Date.now() / 1000));
    const headers: Record<string, string> = {
      "content-type": "application/json",
      authorization: "Bearer " + token,
    };
    if (ios)
      Object.assign(headers, {
        "apns-topic": topic,
        "apns-push-type": "alert",
        "apns-expiration": "0",
        "apns-collapse-id": "phi-wake",
      });
    const body = ios
      ? { aps: { alert: notification }, wakeId }
      : {
          message: {
            token: device,
            notification,
            data: { wakeId },
            android: {
              priority: "high",
              ttl: "0s",
              collapse_key: "phi-wake",
              restricted_package_name: topic,
            },
          },
        };
    const reply = await fetch(url, {
      method: "POST",
      headers,
      redirect: "error",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if ([401, 403].includes(reply.status)) {
      if (ios) apple = undefined;
      else google = undefined;
    }
    await reply.body?.cancel();
    return reply.ok ? null : "push_provider_" + reply.status;
  } catch {
    return "push_provider_error";
  }
}
