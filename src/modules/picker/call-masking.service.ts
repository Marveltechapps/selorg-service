import https from 'https';
import querystring from 'querystring';

/**
 * Exotel click-to-call: Exotel dials the rider first, then bridges to the
 * customer. Neither party sees the other's real number — both see the
 * configured virtual/caller-ID number.
 *
 * Env vars required:
 *   EXOTEL_SID           — Account SID (e.g. "selorg1")
 *   EXOTEL_API_KEY       — API key
 *   EXOTEL_API_TOKEN     — API token
 *   EXOTEL_SUBDOMAIN     — API subdomain (e.g. "api.exotel.com")
 *   EXOTEL_VIRTUAL_NUMBER — Exotel caller-ID number (e.g. "0XXXXXXXX")
 *
 * When Exotel is not configured the function throws so the caller can
 * return a 503 and the app shows a fallback message.
 */

interface ExotelCallResult {
  callSid: string;
  status: string;
}

function isExotelConfigured(): boolean {
  return !!(
    process.env.EXOTEL_SID &&
    process.env.EXOTEL_API_KEY &&
    process.env.EXOTEL_API_TOKEN &&
    process.env.EXOTEL_VIRTUAL_NUMBER
  );
}

/**
 * Initiates a masked call via Exotel.
 * @param riderPhone  E.164 rider number (e.g. "+919876543210")
 * @param customerPhone E.164 customer number — never leaves the backend
 * @returns Exotel call SID and initial status
 */
export async function initiateCall(
  riderPhone: string,
  customerPhone: string,
): Promise<ExotelCallResult> {
  if (!isExotelConfigured()) {
    throw new Error('EXOTEL_NOT_CONFIGURED');
  }

  const sid = process.env.EXOTEL_SID!;
  const apiKey = process.env.EXOTEL_API_KEY!;
  const apiToken = process.env.EXOTEL_API_TOKEN!;
  const subdomain = process.env.EXOTEL_SUBDOMAIN || 'api.exotel.com';
  const virtualNumber = process.env.EXOTEL_VIRTUAL_NUMBER!;

  const body = querystring.stringify({
    From: riderPhone,          // Exotel calls rider first
    To: customerPhone,         // Then bridges to customer
    CallerId: virtualNumber,   // What both parties see
    TimeLimit: 600,            // 10-minute cap
    Record: 'false',
  });

  return new Promise<ExotelCallResult>((resolve, reject) => {
    const options = {
      hostname: subdomain,
      path: `/v1/Accounts/${sid}/Calls/connect.json`,
      method: 'POST',
      auth: `${apiKey}:${apiToken}`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
      },
    };

    const req = https.request(options, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          // Exotel wraps result in { "Call": { "Sid": ..., "Status": ... } }
          const call = json?.Call ?? json;
          if (res.statusCode && res.statusCode >= 400) {
            reject(new Error(call?.Message || `Exotel error ${res.statusCode}`));
          } else {
            resolve({
              callSid: call.Sid || call.CallSid || '',
              status: call.Status || 'queued',
            });
          }
        } catch {
          reject(new Error('Invalid Exotel response'));
        }
      });
    });

    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/**
 * Returns true when the service is available (all env vars set).
 * Used by the controller to decide fallback behaviour.
 */
export { isExotelConfigured };
