import { LoadingAnimation } from "@/components/ui/loading-animation";

export default function Loading() {
  return (
    <div className="w-full min-h-[600px] md:min-h-[800px] flex items-center justify-center">
      <LoadingAnimation text="Loading company..." />
    </div>
  );
}
