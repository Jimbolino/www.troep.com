<?php

declare(strict_types=1);

namespace App\Http\Controllers;

use Illuminate\Filesystem\FilesystemManager;
use Symfony\Component\HttpKernel\Exception\NotFoundHttpException;

class FileListController extends Controller
{
    // R2 can't keep the dates of files copied into it: everything up to the move dates from the upload to S3
    private const MOVED_BEFORE = '2026-12-24';
    private const S3_UPLOAD = '2021-07-11 02:57';

    // bigger files are downloaded from the bucket itself, Lambda can't return more than about 4.5 MB
    private const MAX_PROXY_SIZE = 1024 * 1024;

    private string $dir = 'troep';
    private FilesystemManager $storage;

    public function __construct(FilesystemManager $storage)
    {
        $this->storage = $storage;
    }

    public function show($file)
    {
        if (!$this->storage->exists($this->dir.'/'.$file)) {
            throw new NotFoundHttpException();
        }

        if ($this->storage->directoryExists($this->dir.'/'.$file)) {
            $this->dir .= '/'.$file;

            return $this->index();
        }

        if ($this->storage->providesTemporaryUrls() && $this->storage->size($this->dir.'/'.$file) > self::MAX_PROXY_SIZE) {
            // valid for much longer than the hour that browsers may cache this redirect
            return redirect()->away($this->storage->temporaryUrl($this->dir.'/'.$file, now()->addDay()));
        }

        $headers = [];
        if ('html' === pathinfo($file, \PATHINFO_EXTENSION)) {
            $headers['Content-Type'] = 'text/html';
        }

        return $this->storage->response($this->dir.'/'.$file, null, $headers);
    }

    public function index()
    {
        $listContents = $this->storage->listContents($this->dir);

        $extensionToIcon = [
            'exe' => 'binary',
            'gif' => 'image2',
            'htm' => 'text',
            'html' => 'text',
            'jpg' => 'image2',
            'm3u' => 'sound2',
            'mp3' => 'sound2',
            'php' => 'unknown',
            'png' => 'image2',
            'rar' => 'unknown',
            'txt' => 'text',
        ];

        // the real dates of the files, from an old copy on a server: the bucket only knows when they were uploaded
        $dates = json_decode((string) file_get_contents(resource_path('troep-dates.json')), true, 512, \JSON_THROW_ON_ERROR);

        $files = [];
        foreach ($listContents as $file) {
            if ($file['path'] === $this->dir) {
                continue;
            }
            if ('dir' === $file['type']) {
                $icon = 'folder';
            } else {
                $icon = $extensionToIcon[strtolower(pathinfo($file['path'], \PATHINFO_EXTENSION))] ?? 'unknown';
            }

            $files[] = [
                'basename' => pathinfo($file['path'], \PATHINFO_BASENAME),
                'icon' => $icon,
                'path' => $file['path'],
                'size' => $this->niceSize($file['fileSize'] ?? null),
                'timestamp' => $this->timestamp($file['lastModified'] ?? null, $dates[$file['path']] ?? self::S3_UPLOAD),
            ];
        }

        $data = [
            'files' => $files,
            'dir' => $this->dir,
        ];

        return view('filelist', $data);
    }

    // folders have no date of their own
    private function timestamp(?int $lastModified, string $original): int
    {
        if (null === $lastModified || $lastModified < strtotime(self::MOVED_BEFORE)) {
            return (int) strtotime($original);
        }

        return $lastModified;
    }

    private function niceSize($bytes): string
    {
        if (null === $bytes) {
            return '-';
        }

        $bytes = (float) $bytes;
        $unit = ['', 'K', 'M', 'G'];
        $exp = (int) floor(log($bytes, 1024)) | 0;
        $amount = $bytes / (1024 ** $exp);
        $len = \strlen((string) floor($amount));
        $precision = (int) !($len > 1);

        return round($amount, $precision).$unit[$exp];
    }
}
