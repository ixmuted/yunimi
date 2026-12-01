export type LegalTint = 'clay' | 'olive' | 'sky' | 'kraft' | 'fig' | 'cactus' | 'slate';

export interface LegalFact {
  readonly icon: string;
  readonly tint: LegalTint;
  readonly title: string;
  readonly text: string;
}

export interface LegalFlowNode {
  readonly icon: string;
  readonly tint: LegalTint;
  readonly kicker: string;
  readonly title: string;
  readonly subtitle: string;
  readonly dark?: boolean;
}

export interface LegalSection {
  readonly id: string;
  readonly title: string;
  readonly html: string;
}

export interface LegalFaqItem {
  readonly question: string;
  readonly answerHtml: string;
}

export interface LegalDocSpec {
  readonly kind: 'privacy' | 'terms';
  readonly title: string;
  readonly lede: string;
  readonly tint: LegalTint;
  readonly facts: readonly LegalFact[];
  readonly flowTitle?: string;
  readonly flowNodes?: readonly LegalFlowNode[];
  readonly sections: readonly LegalSection[];
  readonly faqs: readonly LegalFaqItem[];
  readonly other: { readonly href: string; readonly title: string; readonly dir: string };
}
