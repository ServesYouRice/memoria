import type { Metadata } from "next";
import {
  InfoSection,
  PublicInfoPage,
} from "@/components/layout/PublicInfoPage";

export const metadata: Metadata = {
  title: "Privacy",
  description: "How Memoria stores and processes account and canvas data.",
};

export default function PrivacyPage() {
  return (
    <PublicInfoPage
      title="Privacy"
      description="This notice describes the data handled by this Memoria installation."
    >
      <InfoSection title="Data you provide">
        Account details, canvas content, comments, sharing settings, uploaded
        files, API credentials, and optional model-provider credentials are
        stored to provide the service.
      </InfoSection>
      <InfoSection title="Operational data">
        The service records bounded security and diagnostic events such as
        request identifiers, timestamps, endpoint paths, and rate-limit
        activity. Passwords, recovery URLs, raw search queries, and secret
        values are not intentionally written to application logs.
      </InfoSection>
      <InfoSection title="Browser diagnostics">
        Only if the operator configures it, your browser reports errors to their
        error service. A report holds the error, your browser and the page
        address without its query, fragment or share and embed tokens. Console
        text is not sent. Session replay is a separate choice that is off unless
        the operator turns it on. When on, it records a sample of page layout
        and clicks with all text and inputs masked and images, video and
        canvases blocked.
      </InfoSection>
      <InfoSection title="Sharing and integrations">
        Content is disclosed to collaborators or public-link visitors only when
        you enable those features. Data sent to AI providers or outbound
        integrations is governed by the provider and configuration selected by
        the installation owner.
      </InfoSection>
      <InfoSection title="Saved links">
        When you save a link, this installation fetches the page to keep its
        title, description, picture and a copy of its text. A link goes to an AI
        provider only if you turn on &ldquo;Title, tag and summarize links with
        AI&rdquo; in Settings. Then its address, title, description and page
        text are sent to your AI provider, or the installation&apos;s if you
        have none, for a title, tags, a summary and similar-link matching.
      </InfoSection>
      <InfoSection title="Retention and control">
        You can edit or delete content, download a portable account export, and
        delete your account in Settings. Soft-deleted canvas items may remain
        until the installation&apos;s retention cleanup runs. That cleanup also
        deletes ended sign-in sessions, and invitations 30 days after they were
        used or ran out. For a self-hosted installation, contact its operator
        for backup and retention details.
      </InfoSection>
    </PublicInfoPage>
  );
}
