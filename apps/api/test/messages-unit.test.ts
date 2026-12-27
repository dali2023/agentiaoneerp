import { expect, test } from 'vitest';
process.env.SMTP_ALLOW_PRIVATE_HOSTS = 'false';
const { unsupported, unsubscribeToken, readUnsubscribeToken } = await import('../dist/messages/compose.js');
const { sendMail } = await import('../dist/messages/smtp.js');

const mail = { from: { name: 'A', address: 'a@a.example' }, to: { name: 'B', address: 'b@b.example' }, replyTo: null, subject: 's', text: 't', messageId: '<x@a.example>', unsubscribeUrl: null };
test('un serveur d’envoi interne est refusé, par adresse ou par nom', async () => {
  for (const host of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '::1', 'localhost']) {
    await expect(sendMail({ host, port: 25, security: 'none', username: null, password: null }, mail), host).rejects.toMatchObject({ code: 'smtp_host', transient: false });
  }
});

test('chiffres, liens et adresses absents des éléments fournis sont signalés', () => {
  const facts = [{ type: 'need' as const, text: 'Projet ERP en 2027, 1 500 salariés, 30 % de croissance, https://fictif.example/projet', url: null }];
  expect(unsupported('Votre projet 2027 pour 1500 salariés, 30 % : https://fictif.example/projet.', facts)).toEqual([]);
  expect(unsupported('Nous avons 200 clients, un gain de 45 %, voir www.autre.example ou x@autre.example', facts)).toEqual(['www.autre.example', 'x@autre.example', '200', '45 %']);
});

test('jeton de désinscription infalsifiable', () => {
  const a = '11111111-1111-4111-8111-111111111111', b = '22222222-2222-4222-8222-222222222222', token = unsubscribeToken(a, b);
  expect(readUnsubscribeToken(token)).toEqual({ tenantId: a, messageId: b });
  expect(readUnsubscribeToken(token.replace(a, b))).toBeNull();
  expect(readUnsubscribeToken('x')).toBeNull();
});
