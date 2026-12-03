import React from 'react';

export default function JsonLd({ data }: { data: unknown }) {
  if (!data) return null;
  const graph = Array.isArray(data)
    ? { '@context': 'https://schema.org', '@graph': data }
    : data;
  const serialized = JSON.stringify(graph).replace(/</g, '\\u003c');

  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: serialized }}
    />
  );
}
