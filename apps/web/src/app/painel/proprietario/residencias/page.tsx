import PropertyTypePage from '@/components/owner/property-type-page';

export default function ResidenciasPage() {
  return (
    <PropertyTypePage
      type="residence"
      title="Residências"
      subtitle="Residências individuais (uma unidade por imóvel)."
      emptyText="Ainda não há residências cadastradas."
    />
  );
}
