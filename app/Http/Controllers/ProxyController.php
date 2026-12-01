<?php

declare(strict_types=1);

namespace App\Http\Controllers;

use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\BinaryFileResponse;

class ProxyController extends Controller
{
    public function get(Request $request): BinaryFileResponse
    {
        $file = __DIR__.'/../../../resources/static/'.$request->path();
        abort_unless(is_file($file), 404);

        // The deploy package gives every file the same date (1980), so a Last-Modified check would
        // always say "not modified" and Cloudflare would keep serving an old copy: use the content.
        return new BinaryFileResponse($file, autoEtag: true, autoLastModified: false);
    }
}
