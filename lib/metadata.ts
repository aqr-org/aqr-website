import { getStoryblokApi } from '@/lib/storyblok';
import { draftMode } from 'next/headers';
import { unstable_cache } from 'next/cache';
import { Metadata } from 'next';

// Hardcoded fallbacks (last resort)
const HARDCODED_DEFAULTS = {
  title: "AQR: Association for Qualitative Research",
  description: "The UK's principal authority on qualitative research, the hub of qualitative excellence",
  ogImage: "/og-image-base.jpg"
};

// Cached across requests. The previous module-level variable was lost with every new
// function instance, so most requests still paid for the Storyblok call.
const getStoryblokDefaults = unstable_cache(async (isDraftMode: boolean) => {
  try {
    const storyblokApi = getStoryblokApi();
    
    const response = await storyblokApi.get('cdn/stories/site-settings/seo-base', { 
      version: isDraftMode ? 'draft' : 'published' 
    });
    
    const { meta_title, meta_description, og_image } = response.data.story.content;
    
    return {
      title: meta_title || HARDCODED_DEFAULTS.title,
      description: meta_description || HARDCODED_DEFAULTS.description,
      ogImage: og_image?.filename || HARDCODED_DEFAULTS.ogImage,
    };
  } catch (error) {
    console.error('Error fetching Storyblok defaults:', error);
    return HARDCODED_DEFAULTS;
  }
}, ['storyblok-seo-defaults'], { revalidate: 300, tags: ['seo'] });

export async function generatePageMetadata(
  pageData: {
    meta_title?: string;
    meta_description?: string;
    og_image?: { filename: string };
  },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  parentMetadata: any
): Promise<Metadata> {
  // Get Storyblok defaults
  const { isEnabled } = await draftMode();
  const storyblokDefaults = await getStoryblokDefaults(isEnabled);
  
  // Three-tier fallback system
  const title = pageData.meta_title || storyblokDefaults.title || HARDCODED_DEFAULTS.title;
  const description = pageData.meta_description || storyblokDefaults.description || HARDCODED_DEFAULTS.description;
  const ogImage = pageData.og_image?.filename || storyblokDefaults.ogImage || HARDCODED_DEFAULTS.ogImage;
  
  // Combine with parent images
  const previousImages = parentMetadata.openGraph?.images || [];
  const allImages = ogImage ? [ogImage, ...previousImages] : [...previousImages];

  return {
    title,
    description,
    openGraph: {
      title,
      description,
      images: allImages,
    },
  };
}