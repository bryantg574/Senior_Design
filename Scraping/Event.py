from playwright.sync_api import sync_playwright
from bs4 import BeautifulSoup
import csv

# removed URLS of websites used to scrape

def scrape_optimized_events(url):
    html_content = ""
    
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=False)
        page = browser.new_page()
        
        def block_heavy_resources(route):
            if route.request.resource_type in ["image", "font", "media"]:
                route.abort()
            else:
                route.continue_()
                
        page.route("**/*", block_heavy_resources)
        
        print(f"Loading {url}...")
        page.goto(url, wait_until="networkidle")
        
        print("Cleaning up DOM (removing giant SVGs and footer)...")
        page.evaluate("""
            document.querySelectorAll('svg').forEach(svg => svg.remove());
            const footer = document.querySelector('footer');
            if (footer) footer.remove();
        """)
        
        print("Scrolling to trigger Next.js Server Actions (Deep Scroll Mode)...")
        previous_count = 0
        consecutive_failures = 0
        
        max_failures = 10 
        
        while consecutive_failures < max_failures:
            current_count = page.locator('article').count()
            
            # FIX Scroll slightly up, then down to force the IntersectionObserver to fire
            # Sometimes jumping instantly to the bottom breaks React's event listener
            page.evaluate("window.scrollBy(0, -500)")
            page.wait_for_timeout(200)
            page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
            
            try:
                # FIX Increase timeout from 3,000ms to 10,000ms. 
                # As the page gets heavier, Next.js takes longer to respond and patch the DOM.
                with page.expect_response(
                    lambda response: url in response.url and response.request.method == "POST", 
                    timeout=10000
                ):
                    # FIX Give React 1 full second to physically render the new elements 
                    # before we try to count them again.
                    page.wait_for_timeout(1000)
            except Exception:
                pass
            
            new_count = page.locator('article').count()
            
            if new_count == previous_count:
                consecutive_failures += 1
                print(f"No new events detected. Retrying {consecutive_failures}/{max_failures}...")
                # If failing wait 2 seconds to let the server recover
                page.wait_for_timeout(2000)
            else:
                consecutive_failures = 0
                print(f"Loaded {new_count} events...")
                
            previous_count = new_count            
        print("\nFinished scrolling. Grabbing HTML snapshot and closing browser...")
        html_content = page.content()
        browser.close()

    print(f"Parsing HTML payload with BeautifulSoup...")
    soup = BeautifulSoup(html_content, 'html.parser')
    events_data = []
    
    # keep track of URLs weve already added
    seen_urls = set()
    
    event_links = soup.find_all('a', href=lambda href: href and href.startswith('/event/'))
    
    for link in event_links:
        article = link.find('article')
        if not article:
            continue
            
        event_url = "insertURL" + link.get('href', '')
        
        # Deduplication check
        if event_url in seen_urls:
            continue
            
        seen_urls.add(event_url)
        
        title_elem = article.find('h3')
        title = title_elem.get_text(strip=True) if title_elem else "N/A"
        
        desc_elem = article.find('p')
        desc = desc_elem.get_text(strip=True) if desc_elem else "N/A"
        
        img_elem = article.find('img')
        img_url = img_elem.get('src') if img_elem else "N/A"
        
        buttons = article.find_all('button')
        tags_clean = [btn.get_text(strip=True) for btn in buttons if btn.get_text(strip=True)]
        
        spans = article.find_all('span')
        date_time = "N/A"
        for span in spans:
            span_text = span.get_text(strip=True)
            if "·" in span_text:
                date_time = span_text.replace("·", "").strip()
                break
                
        events_data.append({
            "Title": title,
            "Date/Time": date_time,
            "Tags": ", ".join(tags_clean) if tags_clean else "N/A",
            "URL": event_url,
            "Description": desc,
            "Image URL": img_url
        })
        
    return events_data

def save_to_csv(events, filename="events_la_final.csv"):
    if not events:
        print("No events to save.")
        return
        
    headers = events[0].keys()
    with open(filename, mode='w', newline='', encoding='utf-8') as file:
        writer = csv.DictWriter(file, fieldnames=headers)
        writer.writeheader()
        writer.writerows(events)
        
    print(f"\nSaved {len(events)} unique events to {filename}")

if __name__ == "__main__":
    target_url = "insertURL"
    events = scrape_optimized_events(target_url)
    save_to_csv(events)