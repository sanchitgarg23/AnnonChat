import SubHeader from '@/components/SubHeader';

export const metadata = {
  title: 'Privacy | AnonChat',
  description: 'Exactly what AnonChat keeps, and for how long.',
};

const rows: { item: string; where: string; how: string; ttl: string }[] = [
  { item: 'Chat messages and shared images', where: 'Nowhere', how: 'Relayed live between the two browsers, never stored or logged', ttl: 'None' },
  { item: 'Verification selfie', where: 'Server memory only', how: 'Analysed once, then discarded. Never written to disk', ttl: 'Seconds' },
  { item: 'Nickname, bio, gender (while waiting for a match)', where: 'Matching queue', how: 'Removed as soon as you match or disconnect', ttl: 'Max 5 minutes' },
  { item: 'Device ID (used for bans and daily limits)', where: 'Server, as a keyed hash', how: 'Your browser fingerprint is hashed with a server secret and a rotating 30-day salt. The raw value is never stored and cannot be linked after the salt rotates', ttl: '30 days at most' },
  { item: 'Bans', where: 'Server', how: 'Created only after several different users report the same device', ttl: '24 hours' },
  { item: 'Daily match count', where: 'Server', how: 'A counter against the hashed device ID', ttl: '48 hours' },
  { item: 'Reports against a device', where: 'Server', how: 'Set of hashed reporter IDs, used only to count unique reporters', ttl: '7 days' },
  { item: 'Block list', where: 'Server', how: 'Hashed IDs only. Your partner never learns your ID', ttl: '30 days' },
  { item: 'IP address', where: 'Server memory only', how: 'Hashed for rate limiting. Never written to disk or logs by the app', ttl: '1 minute' },
];

export default function PrivacyPage() {
  return (
    <div className="min-h-screen bg-white font-sans text-main">
      <SubHeader />
      <div className="max-w-4xl mx-auto px-6 pb-20">
        <h1 className="text-4xl md:text-5xl font-black tracking-tight text-main mb-3">Privacy</h1>
        <p className="text-sm text-gray-500 font-medium mb-10">
          No accounts, no email, no phone number. This is everything we keep, and for how long.
        </p>

        <div className="overflow-x-auto rounded-2xl border border-gray-200">
          <table className="w-full text-left text-sm">
            <thead className="bg-gray-50 text-[10px] font-black uppercase tracking-widest text-gray-400">
              <tr>
                <th className="p-4">Data</th>
                <th className="p-4">Where</th>
                <th className="p-4">How</th>
                <th className="p-4">Kept for</th>
              </tr>
            </thead>
            <tbody className="text-gray-600">
              {rows.map((r) => (
                <tr key={r.item} className="border-t border-gray-100 align-top">
                  <td className="p-4 font-bold text-main">{r.item}</td>
                  <td className="p-4">{r.where}</td>
                  <td className="p-4">{r.how}</td>
                  <td className="p-4 whitespace-nowrap">{r.ttl}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <section className="space-y-3 mt-10 text-sm text-gray-600">
          <h2 className="text-2xl font-black tracking-tight text-main">On your device</h2>
          <p>
            Your browser stores a device ID, your verification token and a daily match counter in local storage.
            Clear your site data at any time to remove them. A browser fingerprint is used to create the device ID,
            which is what lets us enforce bans without accounts.
          </p>
          <h2 className="text-2xl font-black tracking-tight text-main pt-4">What your chat partner sees</h2>
          <p>Only your nickname, bio and gender. Never your device ID or anything that identifies your device.</p>
        </section>
      </div>
    </div>
  );
}
