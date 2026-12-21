// ── Tests ────────────────────────────────────────────────────────────

import {
  escapeHtml,
  sanitizeEmailUrl,
  feedbackSubmittedEmail,
  ticketStatusEmail,
  contactAutoResponseEmail,
  contactAdminNotificationEmail,
} from '../email-templates';

describe('Email Templates', () => {
  describe('feedbackSubmittedEmail', () => {
    const baseData = {
      feedbackId: 'fb-123',
      userName: 'John Doe',
      userEmail: 'john@test.com',
      type: 'BUG',
      subject: 'Save button broken',
      message: 'The save button does not work when clicked',
      sentiment: 'NEGATIVE',
      category: 'ui',
      priority: 'HIGH',
    };

    it('returns valid HTML string', () => {
      const html = feedbackSubmittedEmail(baseData);

      expect(typeof html).toBe('string');
      expect(html).toContain('<!DOCTYPE html>');
      expect(html).toContain('</html>');
    });

    it('includes feedback details', () => {
      const html = feedbackSubmittedEmail(baseData);

      expect(html).toContain('John Doe');
      expect(html).toContain('john@test.com');
      expect(html).toContain('Save button broken');
      expect(html).toContain('HIGH');
      expect(html).toContain('fb-123');
    });

    it('includes AI summary when provided', () => {
      const html = feedbackSubmittedEmail({
        ...baseData,
        aiSummary: 'User reports a broken save button in the editor',
      });

      expect(html).toContain('AI Summary');
      expect(html).toContain('User reports a broken save button');
    });

    it('excludes AI summary section when not provided', () => {
      const html = feedbackSubmittedEmail(baseData);

      expect(html).not.toContain('AI Summary');
    });

    it('includes screenshot when provided', () => {
      const html = feedbackSubmittedEmail({
        ...baseData,
        screenshotUrl: 'https://img.test/screenshot.png',
      });

      expect(html).toContain('screenshot.png');
      expect(html).toContain('Screenshot');
    });

    it('escapes HTML in user input', () => {
      const html = feedbackSubmittedEmail({
        ...baseData,
        subject: '<script>alert("xss")</script>',
      });

      expect(html).not.toContain('<script>');
      expect(html).toContain('&lt;script&gt;');
    });

    it('escapes preheader HTML breakout and normalizes CRLF to spaces', () => {
      const html = feedbackSubmittedEmail({
        ...baseData,
        userName: 'Alice\r\n</span><a href="https://evil.test">Verify</a>',
      });

      const match = html.match(
        /<span style="display:none;max-height:0;overflow:hidden">([\s\S]*?)<\/span>/
      );
      expect(match).not.toBeNull();
      const preheader = match![1];
      expect(preheader).not.toContain('<a ');
      expect(preheader).not.toContain('\r');
      expect(preheader).not.toContain('\n');
      expect(preheader).toContain(
        'Alice &lt;/span&gt;&lt;a href=&quot;https://evil.test&quot;&gt;Verify&lt;/a&gt;'
      );
    });

    it('escapes feedbackId and priority fields', () => {
      const html = feedbackSubmittedEmail({
        ...baseData,
        feedbackId: 'fb-<img src=x onerror=alert(1)>',
        priority: '<b onclick="bad()">HIGH</b>',
      });

      expect(html).not.toContain('<img src=x');
      expect(html).toContain('fb-&lt;img src=x onerror=alert(1)&gt;');
      expect(html).not.toContain('<b onclick=');
      expect(html).toContain(
        '&lt;b onclick=&quot;bad()&quot;&gt;HIGH&lt;/b&gt;'
      );
    });

    it('omits <img> completely when screenshotUrl is malicious', () => {
      const maliciousUrls = [
        'javascript:alert(1)',
        'data:image/svg+xml,<svg onload=alert(1)>',
        'vbscript:msgbox(1)',
        '//evil.test/track.png',
        '/relative/screenshot.png',
        'java\tscript:alert(1)',
        'https://ok.test/\nfoo',
      ];

      for (const screenshotUrl of maliciousUrls) {
        const html = feedbackSubmittedEmail({ ...baseData, screenshotUrl });
        expect(html).not.toContain('<img');
        expect(html).not.toContain('Attached Screenshot:');
      }
    });

    it('keeps escaped <img> when screenshotUrl is a valid https URL', () => {
      const html = feedbackSubmittedEmail({
        ...baseData,
        screenshotUrl: 'https://img.test/shot.png?a=1&b=2',
      });

      expect(html).toContain(
        '<img src="https://img.test/shot.png?a=1&amp;b=2"'
      );
    });
  });

  describe('ticketStatusEmail', () => {
    const baseData = {
      ticketId: 'tk-456',
      status: 'RESOLVED',
      subject: 'Bug fix applied',
    };

    it('returns valid HTML string', () => {
      const html = ticketStatusEmail(baseData);

      expect(html).toContain('<!DOCTYPE html>');
      expect(html).toContain('Ticket Status Updated');
    });

    it('includes ticket details', () => {
      const html = ticketStatusEmail(baseData);

      expect(html).toContain('tk-456');
      expect(html).toContain('RESOLVED');
      expect(html).toContain('Bug fix applied');
    });

    it('includes resolution when provided', () => {
      const html = ticketStatusEmail({
        ...baseData,
        resolution: 'Fixed the save button handler',
      });

      expect(html).toContain('Resolution');
      expect(html).toContain('Fixed the save button handler');
    });

    it('includes assignee when provided', () => {
      const html = ticketStatusEmail({
        ...baseData,
        assignee: 'admin@company.com',
      });

      expect(html).toContain('admin@company.com');
    });

    it('escapes preheader breakout, ticketId, and status', () => {
      const html = ticketStatusEmail({
        ticketId: 'tk-<script>1</script>',
        status: '<img src=x>',
        subject: 'Help\r\n</span><a href="https://evil.test">Verify</a>',
      });

      const match = html.match(
        /<span style="display:none;max-height:0;overflow:hidden">([\s\S]*?)<\/span>/
      );
      expect(match).not.toBeNull();
      expect(match![1]).not.toContain('<a ');
      expect(match![1]).not.toContain('\r');
      expect(match![1]).not.toContain('\n');
      expect(html).not.toContain('<script>1</script>');
      expect(html).toContain('Ticket ID: tk-&lt;script&gt;1&lt;/script&gt;');
      expect(html).not.toContain('<img src=x>');
      expect(html).toContain('&lt;img src=x&gt;');
    });
  });

  describe('contactAutoResponseEmail', () => {
    it('returns valid HTML with user name and subject', () => {
      const html = contactAutoResponseEmail({
        name: 'Jane',
        subject: 'Billing question',
        originalMessage: 'How do I upgrade?',
        ticketCreated: false,
      });

      expect(html).toContain('Jane');
      expect(html).toContain('Billing question');
      expect(html).toContain('How do I upgrade?');
    });

    it('includes AI response when provided', () => {
      const html = contactAutoResponseEmail({
        name: 'Jane',
        subject: 'Billing',
        originalMessage: 'Question',
        aiResponse: 'You can upgrade from Settings > Billing',
        ticketCreated: false,
      });

      expect(html).toContain('Quick Response');
      expect(html).toContain('You can upgrade from Settings');
    });

    it('includes ticket reference when created', () => {
      const html = contactAutoResponseEmail({
        name: 'Jane',
        subject: 'Issue',
        originalMessage: 'Help',
        ticketCreated: true,
        ticketId: 'tk-abc-12345678',
      });

      expect(html).toContain('support ticket');
      expect(html).toContain('tk-abc-1');
    });

    it('escapes preheader breakout and 8-char ticketId slice', () => {
      const html = contactAutoResponseEmail({
        name: 'Jane',
        subject: 'Q\r\n</span><a href="https://evil.test">Verify</a>',
        originalMessage: 'Help',
        ticketCreated: true,
        ticketId: '<b>1234567890',
      });

      const match = html.match(
        /<span style="display:none;max-height:0;overflow:hidden">([\s\S]*?)<\/span>/
      );
      expect(match).not.toBeNull();
      expect(match![1]).not.toContain('<a ');
      expect(match![1]).not.toContain('\r');
      expect(match![1]).not.toContain('\n');
      expect(html).toContain('(Ref: <strong>&lt;b&gt;12345</strong>)');
      expect(html).not.toContain('<strong><b>');
    });
  });

  describe('contactAdminNotificationEmail', () => {
    it('returns valid HTML with submission details', () => {
      const html = contactAdminNotificationEmail({
        submissionId: 'sub-789',
        name: 'User',
        email: 'user@test.com',
        subject: 'Help needed',
        message: 'I need assistance',
        status: 'NEW',
      });

      expect(html).toContain('Contact Form Submission');
      expect(html).toContain('user@test.com');
      expect(html).toContain('Help needed');
      expect(html).toContain('sub-789');
    });

    it('includes triage result when provided', () => {
      const html = contactAdminNotificationEmail({
        submissionId: 'sub-789',
        name: 'User',
        email: 'user@test.com',
        subject: 'Help',
        message: 'Msg',
        status: 'TRIAGED',
        triageResult: {
          intent: 'billing_inquiry',
          sentiment: 'NEUTRAL',
          confidence: 0.95,
          isSpam: false,
          suggestedAction: 'Route to billing team',
        },
      });

      expect(html).toContain('AI Triage Result');
      expect(html).toContain('billing_inquiry');
      expect(html).toContain('95%');
      expect(html).toContain('Route to billing team');
    });

    it('flags spam when detected', () => {
      const html = contactAdminNotificationEmail({
        submissionId: 'sub-789',
        name: 'Spammer',
        email: 'spam@test.com',
        subject: 'Buy now',
        message: 'Click here',
        status: 'SPAM',
        triageResult: { isSpam: true },
      });

      expect(html).toContain('potential spam');
    });

    it('escapes preheader breakout, submissionId, and status', () => {
      const html = contactAdminNotificationEmail({
        submissionId: 'sub-<script>x</script>',
        name: 'Eve\r\n</span><a href="https://evil.test">Verify</a>',
        email: 'eve@test.com',
        subject: 'Hi',
        message: 'Hello',
        status: '<b>OPEN</b>',
      });

      const match = html.match(
        /<span style="display:none;max-height:0;overflow:hidden">([\s\S]*?)<\/span>/
      );
      expect(match).not.toBeNull();
      expect(match![1]).not.toContain('<a ');
      expect(match![1]).not.toContain('\r');
      expect(match![1]).not.toContain('\n');
      expect(html).toContain(
        'Submission ID: sub-&lt;script&gt;x&lt;/script&gt;'
      );
      expect(html).not.toContain('<b>OPEN</b>');
      expect(html).toContain('&lt;b&gt;OPEN&lt;/b&gt;');
    });

    it('omits <img> on malicious screenshotUrl and keeps valid https URL', () => {
      const base = {
        submissionId: 'sub-1',
        name: 'User',
        email: 'user@test.com',
        subject: 'Help',
        message: 'See attached',
        status: 'NEW',
      };

      const maliciousHtml = contactAdminNotificationEmail({
        ...base,
        screenshotUrl: 'javascript:alert(1)',
      });
      expect(maliciousHtml).not.toContain('<img');
      expect(maliciousHtml).not.toContain('Attached Screenshot:');

      const validHtml = contactAdminNotificationEmail({
        ...base,
        screenshotUrl: 'https://cdn.test/proof.png?sig=1&exp=2',
      });
      expect(validHtml).toContain(
        '<img src="https://cdn.test/proof.png?sig=1&amp;exp=2"'
      );
    });
  });

  describe('escapeHtml', () => {
    it('escapes HTML special characters and handles nullish/non-string values', () => {
      expect(escapeHtml(`<a href="x" data-k='y'>&</a>`)).toBe(
        '&lt;a href=&quot;x&quot; data-k=&#39;y&#39;&gt;&amp;&lt;/a&gt;'
      );
      expect(escapeHtml(null)).toBe('');
      expect(escapeHtml(undefined)).toBe('');
      expect(escapeHtml(42)).toBe('42');
    });
  });

  describe('sanitizeEmailUrl', () => {
    it('accepts https and http URLs, canonicalized and HTML-escaped', () => {
      expect(sanitizeEmailUrl('  https://example.com  ')).toBe(
        'https://example.com/'
      );
      expect(sanitizeEmailUrl('http://example.com/a?x=1&y=2')).toBe(
        'http://example.com/a?x=1&amp;y=2'
      );
    });

    it('rejects unsafe schemes, protocol-relative, relative, control chars, and nullish values', () => {
      expect(sanitizeEmailUrl('javascript:alert(1)')).toBeNull();
      expect(
        sanitizeEmailUrl('data:image/svg+xml,<svg onload=alert(1)>')
      ).toBeNull();
      expect(sanitizeEmailUrl('vbscript:msgbox(1)')).toBeNull();
      expect(sanitizeEmailUrl('//evil.test')).toBeNull();
      expect(sanitizeEmailUrl('/foo')).toBeNull();
      expect(sanitizeEmailUrl('java\tscript:alert(1)')).toBeNull();
      expect(sanitizeEmailUrl('https://ok.test/\nfoo')).toBeNull();
      expect(sanitizeEmailUrl('https://ok.test/\rbar')).toBeNull();
      expect(sanitizeEmailUrl('https://ok.test/\u0000baz')).toBeNull();
      expect(sanitizeEmailUrl('')).toBeNull();
      expect(sanitizeEmailUrl('   ')).toBeNull();
      expect(sanitizeEmailUrl(null)).toBeNull();
      expect(sanitizeEmailUrl(undefined)).toBeNull();
    });
  });
});
