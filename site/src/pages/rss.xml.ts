import rss from '@astrojs/rss';
import type { APIContext } from 'astro';
import { getCollection } from 'astro:content';
import { siteConfig } from '../site.config';

export async function GET(context: APIContext) {
  const posts = await getCollection('blog');
  return rss({
    title: `${siteConfig.name} | Blog`,
    description: siteConfig.description,
    site: context.site!,
    items: posts
      .map((post) => ({
        title: post.data.title,
        pubDate: new Date(post.data.date),
        description: post.data.excerpt,
        categories: post.data.tags,
        link: `/blog/${post.slug}/`,
      }))
      .sort((a, b) => b.pubDate.getTime() - a.pubDate.getTime()),
  });
}
