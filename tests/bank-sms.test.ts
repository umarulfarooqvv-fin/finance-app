import { describe, expect, it } from 'vitest';
import { readBankSms, smsMethod } from '@/lib/bank-sms';

const NOW = '2026-11-25T14:40:05';
const read = (t: string, from = '') => {
  const r = readBankSms(t, NOW, from);
  if (!r.ok) throw new Error(r.reason);
  return r.reading;
};

describe('reading a bank SMS', () => {
  it('Federal: amount, account, VPA, moment and reference', () => {
    expect(read('Rs.450.00 debited from your A/c XX2788 on 24-11-2026 14:32:10 to VPA kkbakery@okaxis. UPI Ref 432112345678. If not done by you, call 18004251199 -Federal Bank')).toEqual({
      amount: 450, ts: '2026-11-24T14:32:10', timed: true, bank: 'Federal', digits: '2788', card: false,
      payee: 'kkbakery@okaxis', ref: '432112345678',
    });
  });

  it('SBI: "debited by", a date like 24Nov26, the name after "trf to"', () => {
    expect(read('Dear UPI user A/C X1234 debited by 120.0 on date 24Nov26 trf to SUPRIYA DRUGS Refno 432198765432. If not u? call 1800111109. -SBI')).toMatchObject({
      amount: 120, ts: '2026-11-24T12:00:00', timed: false, bank: 'SBI', digits: '1234', payee: 'SUPRIYA DRUGS', ref: '432198765432',
    });
  });

  it('HDFC: "Sent Rs. … To NAME On dd/mm/yy"', () => {
    expect(read('Sent Rs.2800.00 From HDFC Bank A/C *5566 To MUHAMMED SUHAIL C H On 25/11/26 Ref 432155554444 Not You? Call 18002586161')).toMatchObject({
      amount: 2800, ts: '2026-11-25T14:40:05', bank: 'HDFC', digits: '5566', payee: 'MUHAMMED SUHAIL C H', ref: '432155554444',
    });
  });

  it('a card: "spent using … Card XX16 … on MERCHANT"', () => {
    expect(read('INR 1,236.00 spent using ICICI Bank Card XX0016 on 04-Nov-26 at HYPER BUDGET SUPER. Avl Limit: INR 41,234.50')).toMatchObject({
      amount: 1236, ts: '2026-11-04T12:00:00', bank: 'ICICI', digits: '0016', card: true, payee: 'HYPER BUDGET SUPER',
    });
  });

  it('Axis: the name in a UPI/P2M/… tail', () => {
    expect(read('INR 75.00 debited A/c no. XX9911 25-11-26, 13:05:44 UPI/P2M/432177778888/B M CAFE Not you? SMS BLOCKUPI', 'AX-AXISBK')).toMatchObject({
      amount: 75, ts: '2026-11-25T13:05:44', bank: 'Axis', digits: '9911', payee: 'B M CAFE', ref: '432177778888',
    });
  });

  it('refuses what is not a payment going out — and says why', () => {
    const no = (t: string) => readBankSms(t, NOW);
    expect(no('Your OTP for UPI is 123456. Do not share.')).toMatchObject({ ok: false, reason: expect.stringMatching(/OTP/) });
    expect(no('Rs.500 credited to your A/c XX2788 by VPA abc@ybl')).toMatchObject({ ok: false, reason: expect.stringMatching(/coming in/) });
    expect(no('Rs.6,172 will be debited from your A/c XX2788 on 01-12-26 towards CRED')).toMatchObject({ ok: false });
    expect(no('ABC has requested money Rs 200 from you on UPI')).toMatchObject({ ok: false });
    expect(no('Hello, your parcel is on the way')).toMatchObject({ ok: false });
  });

  it('the account through the owner’s mapping, never a guess', () => {
    const map = { 'Federal 2788': 'Fi', 'Federal XX16': 'Scapia', 'ICICI XX00': 'Coral' };
    expect(smsMethod({ bank: 'Federal', digits: '2788' }, map)).toBe('Fi');
    expect(smsMethod({ bank: null, digits: '2788' }, map)).toBe('Fi');
    expect(smsMethod({ bank: 'SBI', digits: '1234' }, map)).toBe('SBI');
    expect(smsMethod({ bank: 'HDFC', digits: '5566' }, map)).toBe('');
  });
});
